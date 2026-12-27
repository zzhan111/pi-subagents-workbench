import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { runExternalCli, type ExternalCliRunResult } from "../src/runs/shared/external-cli-runner.ts";
import { resolveCodexExecLaunch } from "../src/runs/shared/codex-exec-adapter.ts";
import { resolveClaudeCodeLaunch, CLAUDE_CODE_ENV_ALLOWLIST, CLAUDE_EMPTY_MCP_CONFIG } from "../src/runs/shared/claude-code-adapter.ts";
import { resolveCursorAgentLaunch } from "../src/runs/shared/cursor-agent-adapter.ts";
import { assertCursorSupervisorResult, CURSOR_SUPERVISOR_PLUGIN } from "./cursor-policy.ts";
import { createDeepSeekDshJsonlParser, createDeepSeekDshPreflight } from "./deepseek-dsh-adapter.ts";
import { createPaneTranscript } from "./pane-transcript.ts";
import { CLEAR_TERMINAL, InteractiveUnavailable, runInteractiveCli, type InteractivePrompt } from "./cli-interactive.ts";
import { NATIVE_MCP_PROFILES, isNativeCliAdapter, type NativeCliAdapter } from "../src/runs/shared/external-cli-contract.ts";
import { writePrivateAtomicJson as writeAtomicJson } from "../src/shared/atomic-json.ts";
import type { ExternalProcessStatus } from "../src/shared/types.ts";
import { nativeInstanceState } from "../src/runs/shared/native-workbench.ts";
import { resolveNodeExecutable } from "../src/shared/node-executable.ts";
import { allocateOwned, paneCommand, rejectUnallocated, alive, awaitIdleShell, closeOwned, herdr, logNativePane, owned, pause, type NativePaneRecord, type Pane } from "./pane-owner.ts";

type Input = Parameters<typeof runExternalCli>[0];
interface Descriptor {
	version: 1;
	instanceId: string;
	parentPid: number;
	parentStart: string;
	environmentDigest: string;
	adapter: NativeCliAdapter;
	supervisorOwnerPath: string;
	requestedModel: string;
	/** Present when the pane should show the program's own full interface. */
	interactivePrompt?: InteractivePrompt;
	// preflight must never be serialized: JSON drops validate(), and a rebuilt local
	// preflight must always win over any descriptor input merge.
	input: Pick<Input, "command" | "args" | "cwd" | "prompt" | "asyncDir" | "stepIndex" | "environment">;
}
function resolveRequestedModel(args: readonly string[] | undefined, explicit?: string): string {
	if (explicit?.trim()) return explicit.trim();
	if (!args?.length) return "cli-default";
	for (let index = 0; index < args.length - 1; index++) {
		if (args[index] === "--model" || args[index] === "-m") {
			const value = args[index + 1];
			if (value?.trim()) return value.trim();
		}
	}
	return "cli-default";
}
function processStillOwned(pid: number, start: string | undefined): boolean {
	try {
		if (!alive(pid)) return false;
		if (start !== undefined) return startTime(pid) === start;
		return true;
	} catch { return false; }
}
/** Opt out of the full interface: `PI_NATIVE_CLI_INTERFACE=transcript`. */
const fullInterfaceEnabled = () => process.env.PI_NATIVE_CLI_INTERFACE?.trim().toLowerCase() !== "transcript";
const SUPERVISOR_READY_FILE = "supervisor-ready.json";
const entry = fileURLToPath(new URL("./cli-runner-entry.mjs", import.meta.url));
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const startTime = (pid: number) => fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ")[19]!;
export function environmentDigest(adapter: NativeCliAdapter) {
	const family = NATIVE_MCP_PROFILES[adapter].family;
	const familyKeys = family === "cursor"
		? ["CURSOR_API_KEY", "CURSOR_API_ENDPOINT", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "AGENT_CLI_CREDENTIAL_STORE"]
		: family === "deepseek"
			? ["DEEPSEEK_API_KEY"]
			: family === "claude"
				? CLAUDE_CODE_ENV_ALLOWLIST.filter((key) => !["PATH", "HOME", "USERPROFILE", "USER", "LOGNAME", "TMPDIR", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR"].includes(key))
				: ["CODEX_HOME", "CODEX_API_KEY", "OPENAI_API_KEY"];
	const keys = ["HOME", "USERPROFILE", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR", ...familyKeys];
	const presenceOnly = (key: string) =>
		key === "DEEPSEEK_API_KEY"
		|| family === "claude" && /^(?:ANTHROPIC_|CLAUDE_CODE_|AWS_|GOOGLE_)/.test(key);
	return digest(JSON.stringify(keys.map(key => [key, presenceOnly(key) ? (process.env[key] ? true : null) : (process.env[key] ?? null)])));
}
function privateJson(file: string) {
	const stat = fs.lstatSync(file);
	if (!stat.isFile() || stat.uid !== process.getuid!() || stat.mode & 0o077 || stat.size > 2 * 1024 * 1024 || fs.realpathSync(file) !== file) throw new Error("Invalid native CLI owner file.");
	return JSON.parse(fs.readFileSync(file, "utf8"));
}
function cursorConfig(input: Pick<Input, "asyncDir" | "environment" | "args">, ownerPath: string) {
	const values = input.environment?.values;
	const home = path.join(path.dirname(ownerPath), "cli");
	const xdg = process.env.XDG_CONFIG_HOME ?? path.join(process.env.HOME!, ".config");
	if (path.basename(ownerPath) !== "owner.json" || !path.dirname(ownerPath).startsWith(path.join(input.asyncDir, "native-supervisor-")) || !values || values.CURSOR_CONFIG_DIR !== home || values.AGENT_CLI_CREDENTIAL_STORE !== "file" || values.XDG_CONFIG_HOME !== xdg || values.XDG_CACHE_HOME !== (process.env.XDG_CACHE_HOME ?? path.join(process.env.HOME!, ".cache")) || Object.keys(values).sort().join() !== "AGENT_CLI_CREDENTIAL_STORE,CURSOR_CONFIG_DIR,XDG_CACHE_HOME,XDG_CONFIG_HOME") throw new Error("Native Cursor environment is not run-owned.");
	const plugin = input.args?.indexOf("--plugin-dir") ?? -1;
	if (plugin < 0 || input.args![plugin + 1] !== path.join(path.dirname(ownerPath), CURSOR_SUPERVISOR_PLUGIN) || input.args!.filter(arg => arg === "--plugin-dir").length !== 1) throw new Error("Native Cursor plugin is not run-owned.");
	const stat = fs.lstatSync(home);
	if (!stat.isDirectory() || stat.uid !== process.getuid!() || stat.mode & 0o077 || fs.realpathSync(home) !== home) throw new Error("Native Cursor configuration is not privately owned.");
	return home;
}
export async function serveNativeCli(descriptorPath: string) {
	const dir = path.dirname(descriptorPath);
	const descriptor = privateJson(descriptorPath) as Descriptor;
	if (descriptor.version !== 1 || !isNativeCliAdapter(descriptor.adapter) || descriptor.environmentDigest !== environmentDigest(descriptor.adapter)) throw new Error("Native CLI descriptor/environment mismatch; no CLI started.");
	const profile = NATIVE_MCP_PROFILES[descriptor.adapter];
	const privateConfig = profile.family === "cursor" ? cursorConfig(descriptor.input, descriptor.supervisorOwnerPath) : undefined;
	const metadata = privateJson(descriptor.supervisorOwnerPath);
	if (!metadata.orchestratorSessionId || !metadata.runId) throw new Error("Native CLI supervisor identity is missing.");
	const parentAlive = () => { try { return alive(descriptor.parentPid) && startTime(descriptor.parentPid) === descriptor.parentStart; } catch { return false; } };
	writeAtomicJson(path.join(dir, "ready.json"), { pid: process.pid, descriptorDigest: digest(fs.readFileSync(descriptorPath, "utf8")) });
	const deadline = Date.now() + 15000;
	while (!fs.existsSync(path.join(dir, "start.json"))) {
		if (!parentAlive() || Date.now() > deadline) throw new Error("Native CLI owner did not authorize startup.");
		await pause();
	}
	const start = privateJson(path.join(dir, "start.json"));
	if (start.instanceId !== descriptor.instanceId || !parentAlive()) throw new Error("Native CLI startup owner changed.");
	// The shell echoed the launch command; the pane is for the agent.
	if (process.stdout.isTTY) process.stdout.write(CLEAR_TERMINAL);
	const transcript = createPaneTranscript(profile.family);
	const beginTranscript = () => transcript.begin(profile.family === "cursor" ? "waiting for cursor agent; session setup can take 30s" : `waiting for ${profile.family} agent`);
	// Cursor's own session setup measured at 15-25s; the other harnesses start faster.
	if (!descriptor.interactivePrompt) beginTranscript();
	const launch = profile.family === "deepseek"
		? (() => {
			const args = descriptor.input.args ?? [];
			const profileIndex = args.indexOf("--profile");
			const prefix = profileIndex >= 0 ? args.slice(0, profileIndex) : [];
			const adapter = descriptor.adapter === "deepseek-dsh-writer" ? "deepseek-dsh-writer" as const : "deepseek-dsh" as const;
			return { command: descriptor.input.command, args, environment: descriptor.input.environment, preflight: createDeepSeekDshPreflight(adapter, prefix), parser: createDeepSeekDshJsonlParser() };
		})()
		: descriptor.adapter === "cursor-agent" || descriptor.adapter === "cursor-agent-writer"
			? resolveCursorAgentLaunch({ adapter: descriptor.adapter, command: descriptor.input.command, cwd: descriptor.input.cwd!, asyncDir: descriptor.input.asyncDir!, stepIndex: descriptor.input.stepIndex! })
			: descriptor.adapter === "claude-code" || descriptor.adapter === "claude-code-writer"
				? (() => {
					const args = descriptor.input.args ?? [];
					if (!args.includes("--strict-mcp-config")) throw new Error("Native Claude requires --strict-mcp-config.");
					const mcpIndex = args.indexOf("--mcp-config");
					const mcpConfig = mcpIndex >= 0 ? args[mcpIndex + 1] : undefined;
					const expectedMcp = path.join(path.dirname(descriptor.supervisorOwnerPath), "supervisor-mcp.json");
					let supervisor = false;
					if (mcpConfig && mcpConfig !== CLAUDE_EMPTY_MCP_CONFIG) {
						if (mcpConfig !== expectedMcp) throw new Error("Native Claude MCP config is not the run-owned supervisor file.");
						supervisor = true;
					}
					return resolveClaudeCodeLaunch({ adapter: descriptor.adapter, command: descriptor.input.command, ...(supervisor ? { supervisor: true } : {}) });
				})()
				: resolveCodexExecLaunch({ adapter: descriptor.adapter as "codex-exec" | "codex-exec-writer", command: descriptor.input.command, asyncDir: descriptor.input.asyncDir!, stepIndex: descriptor.input.stepIndex! });
	let cliPid: number | undefined;
	let cliStart: string | undefined;
	const captureProof = () => {
		if (cliPid && processStillOwned(cliPid, cliStart)) {
			try { writeAtomicJson(path.join(dir, "cli-proof.json"), { pid: cliPid, start: cliStart, executable: fs.readlinkSync(`/proc/${cliPid}/exe`), argv: fs.readFileSync(`/proc/${cliPid}/cmdline`, "utf8").split("\0").filter(Boolean) }); } catch { /* The final process notification can race exit. */ }
		}
	};
	if (launch.parser) {
		const parseLine = launch.parser.parseLine.bind(launch.parser);
		launch.parser.parseLine = line => {
			const progress = parseLine(line);
			const event = JSON.parse(line);
			if (profile.family === "cursor") assertCursorSupervisorResult(event);
			if (event.type === "thread.started" && typeof event.thread_id === "string") writeAtomicJson(path.join(dir, "thread.json"), { threadId: event.thread_id });
			if (profile.family === "cursor" && event.type === "system" && event.subtype === "init" && typeof event.session_id === "string") { writeAtomicJson(path.join(dir, "thread.json"), { threadId: event.session_id, model: event.model }); captureProof(); }
			return progress;
		};
	}
	let stop: (() => void) | undefined, timeout: (() => void) | undefined, stopping = false;
	const monitor = setInterval(() => {
		if (stopping) return;
		const file = path.join(dir, "stop.json");
		if (!fs.existsSync(file) && parentAlive()) return;
		stopping = true;
		const reason = fs.existsSync(file) ? privateJson(file).reason : "stop";
		(reason === "timeout" ? timeout : stop)?.();
	}, 100);
	try {
		// Locally rebuilt preflight (with validate) must win; never let descriptor input overwrite it.
		const shared = { ...launch, ...descriptor.input, preflight: launch.preflight, registerStop: (value: (() => void) | undefined) => { stop = value; }, registerTimeout: (value: (() => void) | undefined) => { timeout = value; }, onProcess: (value: ExternalProcessStatus) => {
			writeAtomicJson(path.join(dir, "process.json"), value);
			if (typeof value.pid === "number" && value.pid !== cliPid) {
				cliPid = value.pid;
				try { cliStart = startTime(value.pid); } catch { cliStart = undefined; }
			}
			captureProof();
		} };
		let result: ExternalCliRunResult | undefined;
		if (descriptor.interactivePrompt && (profile.family === "claude" || profile.family === "codex")) {
			try {
				result = await runInteractiveCli(shared, {
					family: profile.family,
					prompt: descriptor.interactivePrompt,
					privateDir: path.dirname(descriptor.supervisorOwnerPath),
					...(profile.family === "codex" || "supervisor" in launch && launch.supervisor ? { supervisorReadyPath: path.join(path.dirname(descriptor.supervisorOwnerPath), SUPERVISOR_READY_FILE) } : {}),
					onThread: threadId => writeAtomicJson(path.join(dir, "thread.json"), { threadId }),
				});
			} catch (error) {
				if (!(error instanceof InteractiveUnavailable) || stopping) throw error;
				beginTranscript();
				transcript.note(`Transcript view: ${error.message}.`);
			}
		}
		result ??= await runExternalCli({ ...shared, onStdout: chunk => transcript.push(chunk.toString("utf8")), onStderr: chunk => transcript.pushStderr(chunk.toString("utf8")) });
		writeAtomicJson(path.join(dir, "result.json"), result);
		transcript.flush();
	} finally {
		clearInterval(monitor);
		if (privateConfig) fs.rmSync(privateConfig, { recursive: true, force: true });
		// owner.json, supervisor patch, cursor plugin dir, and last-tool-result live under this tree.
		fs.rmSync(path.dirname(descriptor.supervisorOwnerPath), { recursive: true, force: true });
	}
}

export async function runNativeCli(input: Input, adapter: NativeCliAdapter, invocation: { runId: string; agent: string; childIndex: number; supervisorOwnerPath: string; model?: string; interactivePrompt?: InteractivePrompt }) {
	const { interactivePrompt, ...identity } = invocation;
	const profile = NATIVE_MCP_PROFILES[adapter];
	if (!profile || !process.env.HERDR_PANE_ID || !process.env.PI_NATIVE_WORKBENCH_DIR || profile.family === "codex" && input.environment?.values) throw new Error("Native CLI requires an explicit workbench owner and machine-owned CLI environment.");
	const metadata = privateJson(invocation.supervisorOwnerPath);
	if (metadata.runId !== invocation.runId || metadata.agent !== invocation.agent || metadata.childIndex !== invocation.childIndex) throw new Error("Native CLI supervisor owner mismatch.");
	if (profile.family === "cursor") cursorConfig(input, invocation.supervisorOwnerPath);
	const main = herdr("pane", "get", process.env.HERDR_PANE_ID).pane as Pane;
	if (main.tab_id !== process.env.HERDR_TAB_ID || main.workspace_id !== process.env.HERDR_WORKSPACE_ID) throw new Error("Native CLI orchestrator identity mismatch.");
	const instanceId = randomUUID();
	const dir = fs.mkdtempSync(path.join(input.asyncDir, `${profile.family}-native-`));
	const command = fs.realpathSync(path.isAbsolute(input.command) ? input.command : execFileSync("which", [input.command], { encoding: "utf8" }).trim());
	const requestedModel = resolveRequestedModel(input.args, invocation.model);
	const descriptor: Descriptor = { version: 1, instanceId, parentPid: process.pid, parentStart: startTime(process.pid), environmentDigest: environmentDigest(adapter), adapter, supervisorOwnerPath: invocation.supervisorOwnerPath, requestedModel, ...(interactivePrompt && fullInterfaceEnabled() && (profile.family === "claude" || profile.family === "codex") ? { interactivePrompt } : {}), input: { command, args: input.args, cwd: input.cwd, prompt: input.prompt, asyncDir: input.asyncDir, stepIndex: input.stepIndex, environment: input.environment } };
	const descriptorPath = path.join(dir, "owner.json");
	writeAtomicJson(descriptorPath, descriptor);
	type Record = NativePaneRecord & { kind: "codex-cli" | "cursor-cli" | "deepseek-cli" | "claude-cli"; invocation: typeof identity & { instanceId: string }; descriptorPath: string; cliPid?: number; cliStart?: string; threadId?: string; requestedModel: string; observedModel?: string };
	let record: Record | undefined;
	let started = false;
	nativeInstanceState(instanceId, "preparing");
	const stop = (reason: "stop" | "timeout") => writeAtomicJson(path.join(dir, "stop.json"), { reason });
	input.registerStop?.(() => stop("stop")); input.registerTimeout?.(() => stop("timeout"));
	try {
		const label = `${profile.family}${requestedModel === "cli-default" ? "" : ` · ${requestedModel}`}`;
		const allocation = await allocateOwned({ ...identity, instanceId }, input.cwd, label);
		const pane = allocation.pane;
		const kind = profile.family === "cursor"
			? "cursor-cli" as const
			: profile.family === "deepseek"
				? "deepseek-cli" as const
				: profile.family === "claude"
					? "claude-cli" as const
					: "codex-cli" as const;
		record = { ...allocation, kind, invocation: { ...identity, instanceId }, descriptorPath, requestedModel, label };
		logNativePane(record);
		await awaitIdleShell(record);
		herdr("pane", "run", pane.pane_id, paneCommand([resolveNodeExecutable(), "--experimental-strip-types", entry, descriptorPath]));
		started = true;
		const readyDeadline = Date.now() + 20000;
		while (!fs.existsSync(path.join(dir, "ready.json"))) {
			if (fs.existsSync(path.join(dir, "error.json"))) throw new Error(privateJson(path.join(dir, "error.json")).message);
			if (Date.now() > readyDeadline) throw new Error("Native CLI host readiness timed out; pane retained.");
			await pause();
		}
		const ready = privateJson(path.join(dir, "ready.json"));
		owned(record);
		const projection = herdr("pane", "process-info", "--pane", pane.pane_id).process_info;
		const argv = fs.readFileSync(`/proc/${ready.pid}/cmdline`, "utf8").split("\0");
		const tty = fs.readlinkSync(`/proc/${ready.pid}/fd/0`);
		if (ready.descriptorDigest !== digest(fs.readFileSync(descriptorPath, "utf8")) || !argv.includes(entry) || !argv.includes(descriptorPath) || !tty.startsWith("/dev/pts/") || fs.readlinkSync(`/proc/${ready.pid}/fd/1`) !== tty || projection.shell_pid !== record.shellPid || !projection.foreground_processes.some((item: { pid: number }) => item.pid === ready.pid)) throw new Error("Native CLI host PID/TTY/descriptor ownership mismatch.");
		record.pid = ready.pid; record.state = "ready"; logNativePane(record);
		writeAtomicJson(path.join(dir, "start.json"), { instanceId });
		let lastProcess = "", stdoutOffset = 0, stderrOffset = 0;
		const drain = (file: string, offset: number, callback?: (chunk: Buffer) => void) => {
			if (!fs.existsSync(file)) return offset;
			const size = fs.statSync(file).size;
			if (size < offset) throw new Error("Native CLI log was truncated during execution.");
			const fd = fs.openSync(file, "r");
			try {
				while (offset < size) {
					const chunk = Buffer.alloc(Math.min(65536, size - offset));
					const count = fs.readSync(fd, chunk, 0, chunk.length, offset);
					if (!count) break;
					callback?.(chunk.subarray(0, count)); offset += count;
				}
				return offset;
			} finally { fs.closeSync(fd); }
		};
		const update = () => {
			const file = path.join(dir, "process.json");
			if (fs.existsSync(file)) {
				const text = fs.readFileSync(file, "utf8");
				if (text !== lastProcess) {
					lastProcess = text;
					const value = JSON.parse(text);
					record!.cliPid = value.pid;
					if (typeof value.pid === "number") {
						try { record!.cliStart = value.start ?? startTime(value.pid); } catch { /* process may have exited */ }
					}
					input.onProcess?.(value);
				}
			}
			stdoutOffset = drain(path.join(input.asyncDir, `external-${input.stepIndex}.stdout.log`), stdoutOffset, input.onStdout);
			stderrOffset = drain(path.join(input.asyncDir, `external-${input.stepIndex}.stderr.log`), stderrOffset, input.onStderr);
		};
		while (!fs.existsSync(path.join(dir, "result.json"))) {
			update();
			if (fs.existsSync(path.join(dir, "error.json"))) throw new Error(privateJson(path.join(dir, "error.json")).message);
			if (!alive(record.pid!)) throw new Error("Native CLI host exited without a terminal result.");
			await new Promise(resolve => setTimeout(resolve, 100));
		}
		update();
		const result = privateJson(path.join(dir, "result.json")) as ExternalCliRunResult;
		const thread = path.join(dir, "thread.json");
		if (fs.existsSync(thread)) { const value = privateJson(thread); record.threadId = value.threadId; if (profile.family === "cursor" && typeof value.model === "string") record.observedModel = value.model; }
		const deadline = Date.now() + 10000;
		while (alive(record.pid!)) { if (Date.now() > deadline) throw new Error("Native CLI host remains alive; pane retained."); await pause(); }
		const cliPid = result.externalProcess.pid;
		const cliIdentity = record.cliStart ?? (() => {
			try {
				const proof = path.join(dir, "cli-proof.json");
				return fs.existsSync(proof) ? privateJson(proof).start as string | undefined : undefined;
			} catch { return undefined; }
		})();
		if (cliPid && processStillOwned(cliPid, cliIdentity)) throw new Error("Native CLI CLI remains alive; pane retained.");
		record.state = "settled"; logNativePane(record);
		await closeOwned(record);
		return result;
	} catch (error) {
		if (!record) rejectUnallocated(instanceId);
		else if (!started) await closeOwned(record);
		else {
			stop("stop");
			// Retain uncertain ownership. Root finish must not hide a live or unverified pane.
			logNativePane(record);
		}
		throw error;
	} finally {
		input.registerStop?.(undefined);
		input.registerTimeout?.(undefined);
		// Only delete run-owned dirs after host + CLI are proven gone (settled), or when the
		// host never started. Retained/uncertain paths must leave directories in place.
		const runOwnedDirsSafeToDelete = !record || !started || record.state === "settled";
		if (runOwnedDirsSafeToDelete) {
			fs.rmSync(path.dirname(invocation.supervisorOwnerPath), { recursive: true, force: true });
			for (const directory of input.temporaryDirectories ?? []) {
				try { fs.rmSync(directory, { recursive: true, force: true }); }
				catch { /* run-owned adapter temp dirs are best-effort after settlement */ }
			}
		}
	}
}
