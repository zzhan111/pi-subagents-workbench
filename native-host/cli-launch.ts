import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ChildSupervisorMetadata } from "../src/runs/shared/child-runtime-config.ts";
import type { ExternalCliCapabilityNarrowing, ExternalCliRunnerStatus } from "../src/shared/types.ts";
import type { runExternalCli } from "../src/runs/shared/external-cli-runner.ts";
import { NATIVE_MCP_PROFILES, type NativeCliAdapter } from "../src/runs/shared/external-cli-contract.ts";
import {
	CLAUDE_EMPTY_MCP_CONFIG,
	CLAUDE_SUPERVISOR_ALLOWED_TOOL,
	CLAUDE_SUPERVISOR_MCP_SERVER,
} from "../src/runs/shared/claude-code-adapter.ts";
import { ensureSupervisorChannelDir } from "../src/intercom/native-supervisor-channel.ts";
import { resolveNodeExecutable } from "../src/shared/node-executable.ts";
import { createCursorPolicy } from "./cursor-policy.ts";

// initialize includes the server's cold start (strip-types imports), which parallel child
// launches on a loaded host pushed past 12s; Claude itself waits up to 600s for this server.
const CLAUDE_MCP_PROBE_RPC_TIMEOUT_MS = 45_000;
const CLAUDE_MCP_PROBE_TIMEOUT_MS = 60_000;
const CLAUDE_MCP_PROBE_MAX_BUFFER = 64 * 1024;

type Launch = Pick<Parameters<typeof runExternalCli>[0], "command" | "args" | "preflight" | "parser" | "environment" | "promptFilePath" | "finalOutputPath" | "temporaryDirectories"> & {
	patchPath?: string;
	supervisor?: boolean;
};

function assertRunOwnedPatchPath(patchPath: string, asyncDir: string, label: string): string {
	if (!path.isAbsolute(patchPath)) throw new Error(`${label} patch path must be absolute.`);
	const asyncRoot = fs.realpathSync(asyncDir);
	let resolved: string;
	try {
		resolved = fs.realpathSync(patchPath);
	} catch {
		resolved = path.resolve(patchPath);
	}
	if (resolved !== asyncRoot && !resolved.startsWith(asyncRoot + path.sep)) throw new Error(`${label} patch is not under the run-owned async directory.`);
	return resolved;
}

function flagValue(args: readonly string[], flag: string): string | undefined {
	const index = args.indexOf(flag);
	if (index < 0 || index + 1 >= args.length) return undefined;
	return args[index + 1];
}

function setFlagValue(args: string[], flag: string, value: string): void {
	const index = args.indexOf(flag);
	if (index < 0) throw new Error(`Claude launch is missing ${flag}.`);
	args[index + 1] = value;
}

function appendAllowedTool(args: string[], tool: string): void {
	const index = args.indexOf("--allowedTools");
	if (index >= 0 && args[index + 1] !== undefined) {
		const current = args[index + 1]!;
		const parts = current.split(",").filter(Boolean);
		if (!parts.includes(tool)) args[index + 1] = [...parts, tool].join(",");
		return;
	}
	const mcpIndex = args.indexOf("--mcp-config");
	if (mcpIndex < 0) throw new Error("Claude launch is missing --mcp-config before supervisor allowlist injection.");
	args.splice(mcpIndex + 2, 0, "--allowedTools", tool);
}

function probeClaudeSupervisorMcp(node: string, serverPath: string, ownerPath: string): void {
	const script = [
		"const { spawn } = require('node:child_process');",
		"const child = spawn(process.argv[1], process.argv.slice(2), { stdio: ['pipe', 'pipe', 'pipe'] });",
		"let buffer = '';",
		"const pending = new Map();",
		"let seq = 0;",
		"child.stdout.setEncoding('utf8');",
		"child.stdout.on('data', chunk => {",
		"  buffer += chunk;",
		"  for (;;) {",
		"    const end = buffer.indexOf('\\n');",
		"    if (end < 0) break;",
		"    const line = buffer.slice(0, end);",
		"    buffer = buffer.slice(end + 1);",
		"    if (!line.trim()) continue;",
		"    const message = JSON.parse(line);",
		"    const waiter = pending.get(message.id);",
		"    if (waiter) { pending.delete(message.id); waiter(message); }",
		"  }",
		"});",
		"function rpc(method, params) {",
		"  const id = ++seq;",
		"  return new Promise((resolve, reject) => {",
		`    const timer = setTimeout(() => reject(new Error('MCP probe timed out on ' + method)), ${CLAUDE_MCP_PROBE_RPC_TIMEOUT_MS});`,
		"    pending.set(id, (message) => { clearTimeout(timer); resolve(message); });",
		"    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n');",
		"  });",
		"}",
		"(async () => {",
		"  try {",
		"    const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'pi-claude-bind-probe', version: '1' } });",
		"    if (init.error) throw new Error(JSON.stringify(init.error));",
		"    const listed = await rpc('tools/list', {});",
		"    if (listed.error) throw new Error(JSON.stringify(listed.error));",
		"    const names = (listed.result?.tools ?? []).map((tool) => tool.name);",
		"    if (names.length !== 1 || names[0] !== 'contact_supervisor') throw new Error('Unexpected supervisor tools: ' + JSON.stringify(names));",
		"    child.stdin.end();",
		"    process.exit(0);",
		"  } catch (error) {",
		"    console.error(error instanceof Error ? error.message : String(error));",
		"    try { child.kill('SIGKILL'); } catch {}",
		"    process.exit(1);",
		"  }",
		"})();",
	].join("\n");
	const result = spawnSync(node, ["-e", script, node, "--experimental-strip-types", serverPath, ownerPath], {
		encoding: "utf8",
		timeout: CLAUDE_MCP_PROBE_TIMEOUT_MS,
		killSignal: "SIGKILL",
		maxBuffer: CLAUDE_MCP_PROBE_MAX_BUFFER,
		windowsHide: true,
	});
	if (result.error) throw new Error(`Claude supervisor MCP probe failed: ${result.error.message}`, { cause: result.error });
	if (result.status !== 0) throw new Error(`Claude supervisor MCP probe exited ${result.status}: ${(result.stderr || result.stdout || "").trim()}`);
}

export function nativeCliBackendEnabled() {
	return Boolean(process.env.PI_NATIVE_WORKBENCH_DIR && process.env.PI_SUBAGENT_LOCAL_BACKEND_MODULE && path.resolve(process.env.PI_SUBAGENT_LOCAL_BACKEND_MODULE) === fileURLToPath(new URL("./backend.ts", import.meta.url)));
}

export function bindNativeCliSupervisor<L extends Launch>(
	adapter: NativeCliAdapter,
	launch: L,
	metadata: ChildSupervisorMetadata & { model: string },
	asyncDir: string,
	capabilities?: ExternalCliCapabilityNarrowing,
	cwd?: string,
): L & { ownerPath: string; supervisorBinding?: NonNullable<ExternalCliRunnerStatus["supervisorBinding"]> } {
	if (capabilities?.supervisor === false) throw new Error("Native CLI supervisor was explicitly disabled by this profile; refusing to widen its capabilities.");
	if (!metadata.orchestratorSessionId || !metadata.runId || !metadata.agent || !path.isAbsolute(metadata.channelDir) || !Number.isInteger(metadata.childIndex) || metadata.childIndex < 0) throw new Error("Native CLI requires an exact parent supervisor identity.");
	const { model: _model, ...ownerMetadata } = metadata;
	fs.mkdirSync(metadata.channelDir, { recursive: true, mode: 0o700 });
	const stat = fs.lstatSync(metadata.channelDir);
	if (!stat.isDirectory() || stat.uid !== process.getuid!() || stat.mode & 0o077 || fs.realpathSync(metadata.channelDir) !== metadata.channelDir) throw new Error("Native CLI supervisor channel is not privately owned.");
	ensureSupervisorChannelDir(metadata.channelDir);
	const directory = fs.mkdtempSync(path.join(asyncDir, `native-supervisor-${metadata.childIndex}-`));
	try {
		const ownerPath = path.join(directory, "owner.json");
		fs.writeFileSync(ownerPath, JSON.stringify(ownerMetadata), { mode: 0o600, flag: "wx" });
		const args = [...(launch.args ?? [])];
		let environment = launch.environment;
		const profile = NATIVE_MCP_PROFILES[adapter];
		const node = resolveNodeExecutable();
		let supervisorBinding: NonNullable<ExternalCliRunnerStatus["supervisorBinding"]> | undefined = { channelDir: metadata.channelDir, runId: metadata.runId, orchestratorSessionId: metadata.orchestratorSessionId };
		if (profile.family === "codex") {
			args.splice(1, 0, "-c", `mcp_servers.pi_supervisor.command=${JSON.stringify(node)}`, "-c", `mcp_servers.pi_supervisor.args=${JSON.stringify(["--experimental-strip-types", fileURLToPath(new URL("./codex-supervisor-mcp.mjs", import.meta.url)), ownerPath])}`, "-c", "mcp_servers.pi_supervisor.tool_timeout_sec=600", "-c", "mcp_servers.pi_supervisor.required=true");
		} else if (profile.family === "deepseek") {
			const basePatchIndex = args.indexOf("--patch");
			if (basePatchIndex < 0 || !args[basePatchIndex + 1]) throw new Error("DeepSeek launch is missing its base --patch.");
			assertRunOwnedPatchPath(args[basePatchIndex + 1]!, asyncDir, "DeepSeek base");
			if (typeof launch.patchPath === "string") assertRunOwnedPatchPath(launch.patchPath, asyncDir, "DeepSeek base");
			const supervisorPatchPath = path.join(directory, "cordis.supervisor.patch.yml");
			assertRunOwnedPatchPath(supervisorPatchPath, asyncDir, "DeepSeek supervisor");
			const supervisorBody = [
				"- insert:",
				"  - id: mcp-client-pi-supervisor",
				"    name: '@deepseek-ai/dsh-mcp-client'",
				"    config:",
				"      serverName: pi_supervisor",
				"      transport: stdio",
				`      command: ${JSON.stringify(node)}`,
				"      args:",
				"        - --experimental-strip-types",
				`        - ${JSON.stringify(fileURLToPath(new URL("./codex-supervisor-mcp.mjs", import.meta.url)))}`,
				`        - ${JSON.stringify(ownerPath)}`,
				"      toolCallTimeoutMs: 600000",
				"      failOnStartupError: true",
				"",
			].join("\n");
			fs.writeFileSync(supervisorPatchPath, supervisorBody, { encoding: "utf8", mode: 0o600, flag: "wx" });
			fs.chmodSync(supervisorPatchPath, 0o600);
			// dsh only accepts launcher flags before the app flags, so keep both patches adjacent.
			const baseValueIndex = basePatchIndex + 1;
			args.splice(baseValueIndex + 1, 0, "--patch", supervisorPatchPath);
		} else if (profile.family === "claude") {
			if (launch.supervisor !== true) {
				supervisorBinding = undefined;
			} else {
				const mcpConfig = flagValue(args, "--mcp-config");
				if (mcpConfig !== CLAUDE_EMPTY_MCP_CONFIG) throw new Error(`Claude supervisor bind requires empty MCP placeholder, got ${JSON.stringify(mcpConfig)}.`);
				if (!args.includes("--strict-mcp-config")) throw new Error("Claude supervisor bind requires --strict-mcp-config.");
				const serverPath = fileURLToPath(new URL("./codex-supervisor-mcp.mjs", import.meta.url));
				const mcpPath = path.join(directory, "supervisor-mcp.json");
				const mcpBody = {
					mcpServers: {
						[CLAUDE_SUPERVISOR_MCP_SERVER]: {
							type: "stdio",
							command: node,
							args: ["--experimental-strip-types", serverPath, ownerPath],
							timeout: 600000,
							alwaysLoad: true,
						},
					},
				};
				fs.writeFileSync(mcpPath, JSON.stringify(mcpBody), { mode: 0o600, flag: "wx" });
				fs.chmodSync(mcpPath, 0o600);
				setFlagValue(args, "--mcp-config", mcpPath);
				appendAllowedTool(args, CLAUDE_SUPERVISOR_ALLOWED_TOOL);
				probeClaudeSupervisorMcp(node, serverPath, ownerPath);
			}
		} else {
			if (!cwd || !path.isAbsolute(cwd)) throw new Error("Native Cursor requires its exact workspace.");
			const mode = args.indexOf("--mode");
			if (mode >= 0) { if (args[mode + 1] !== "ask") throw new Error("Unexpected Cursor execution mode."); args.splice(mode, 2); }
			const policy = createCursorPolicy({ ownerPath, command: launch.command, cwd, readOnly: profile.access === "read-only" });
			args.unshift("--trust", "--plugin-dir", policy.pluginDirectory);
			environment = policy.environment;
		}
		return { ...launch, args, environment, ...(supervisorBinding ? { supervisorBinding } : {}), ownerPath };
	} catch (error) {
		fs.rmSync(directory, { recursive: true, force: true });
		throw error;
	}
}
