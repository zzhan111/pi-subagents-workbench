import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { externalEnvironment } from "../src/runs/shared/external-cli-runner.ts";
import { CURSOR_AGENT_ENV_ALLOWLIST } from "../src/runs/shared/cursor-agent-adapter.ts";
import { resolveNodeExecutable } from "../src/shared/node-executable.ts";

export const CURSOR_SUPERVISOR_PLUGIN = "pi-supervisor";
// Cursor namespaces local plugins by directory basename, not manifest name.
export const CURSOR_SUPERVISOR_NAMESPACE = `plugin-${CURSOR_SUPERVISOR_PLUGIN}-${CURSOR_SUPERVISOR_PLUGIN}`;
function readConfig(file: string) {
	if (!fs.existsSync(file)) return {};
	const stat = fs.statSync(file);
	if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error("Unsupported Cursor configuration file.");
	const value = JSON.parse(fs.readFileSync(file, "utf8"));
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Cursor configuration must be an object.");
	return value;
}
export function assertCursorSupervisorResult(event: { type?: unknown; subtype?: unknown; tool_call?: { mcpToolCall?: { args?: { providerIdentifier?: unknown }; result?: { error?: unknown; rejected?: unknown; success?: { isError?: unknown } } } } }) {
	const call = event.type === "tool_call" && event.subtype === "completed" ? event.tool_call?.mcpToolCall : undefined;
	if (call?.args?.providerIdentifier === CURSOR_SUPERVISOR_NAMESPACE && (call.result?.error || call.result?.rejected || call.result?.success?.isError === true)) throw new Error("Required Cursor supervisor tool failed; refusing alternate routes.");
}
export function createCursorPolicy(input: { ownerPath: string; command: string; cwd: string; readOnly: boolean }) {
	const originalHome = process.env.HOME;
	if (!originalHome || !path.isAbsolute(originalHome)) throw new Error("Cursor requires its machine-owned home identity.");
	const xdg = process.env.XDG_CONFIG_HOME ?? path.join(originalHome, ".config");
	const cache = process.env.XDG_CACHE_HOME ?? path.join(originalHome, ".cache");
	if (!path.isAbsolute(xdg) || !path.isAbsolute(cache)) throw new Error("Cursor credential/cache directories must be absolute.");
	if (!process.env.CURSOR_API_KEY) {
		const auth = fs.lstatSync(path.join(xdg, "cursor", "auth.json"));
		if (!auth.isFile() || auth.uid !== process.getuid!() || auth.mode & 0o077) throw new Error("Native Cursor requires an existing private file login or CURSOR_API_KEY.");
	}
	const source = process.env.CURSOR_CONFIG_DIR ?? (process.env.XDG_CONFIG_HOME ? path.join(xdg, "cursor") : path.join(originalHome, ".cursor"));
	for (const file of [path.join(originalHome, ".cursor", "mcp.json"), path.join(source, "mcp.json")]) {
		if (readConfig(file).mcpServers?.[CURSOR_SUPERVISOR_NAMESPACE]) throw new Error("Machine MCP configuration conflicts with the fixed-parent supervisor.");
	}
	for (let directory = path.resolve(input.cwd);;) {
		if (readConfig(path.join(directory, ".cursor", "mcp.json")).mcpServers?.[CURSOR_SUPERVISOR_NAMESPACE]) throw new Error("Workspace MCP configuration conflicts with the fixed-parent supervisor.");
		if (input.readOnly) {
			const project = readConfig(path.join(directory, ".cursor", "cli.json"));
			if (["permissions", "approvalMode", "sandbox"].some(key => key in project)) throw new Error("Native read-only Cursor cannot accept project permission overrides.");
		}
		const parent = path.dirname(directory); if (parent === directory) break; directory = parent;
	}
	const config = readConfig(path.join(source, "cli-config.json"));
	const permissions = config.permissions ?? { allow: [], deny: [] };
	if (!permissions || typeof permissions !== "object" || Array.isArray(permissions)) throw new Error("Unsupported Cursor permission configuration.");
	if (![permissions.allow ?? [], permissions.deny ?? []].every(value => Array.isArray(value) && value.every(item => typeof item === "string"))) throw new Error("Unsupported Cursor permission configuration.");
	if ((permissions.deny ?? []).some((rule: string) => rule.startsWith("Mcp(") && [CURSOR_SUPERVISOR_NAMESPACE, `${CURSOR_SUPERVISOR_NAMESPACE}:contact_supervisor`].some(target => path.matchesGlob(target, rule.slice(4, -1))))) throw new Error("Machine Cursor policy denies the required supervisor tool.");
	const directory = path.dirname(input.ownerPath), configDir = path.join(directory, "cli"), pluginDirectory = path.join(directory, CURSOR_SUPERVISOR_PLUGIN);
	const environment = { allowlist: [...CURSOR_AGENT_ENV_ALLOWLIST, "CURSOR_API_ENDPOINT", "CURSOR_CONFIG_DIR", "AGENT_CLI_CREDENTIAL_STORE", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"], values: { CURSOR_CONFIG_DIR: configDir, XDG_CONFIG_HOME: xdg, XDG_CACHE_HOME: cache, AGENT_CLI_CREDENTIAL_STORE: "file" } };
	const env = externalEnvironment(environment.allowlist, environment.values);
	const server = fileURLToPath(new URL("./codex-supervisor-mcp.mjs", import.meta.url));
	const node = resolveNodeExecutable();
	// Management mcp/list-tools does not enumerate runtime plugins. Probe the same stdio server instead.
	const options = { cwd: input.cwd, env, encoding: "utf8" as const, timeout: 15000, maxBuffer: 65536 };
	const requests = [{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "pi-native-preflight", version: "1" } } }, { jsonrpc: "2.0", id: 2, method: "tools/list" }];
	try {
		fs.mkdirSync(configDir, { mode: 0o700 }); fs.mkdirSync(path.join(pluginDirectory, ".cursor-plugin"), { recursive: true, mode: 0o700 });
		const allow = [...(permissions.allow ?? [])].filter(value => !input.readOnly || !value.startsWith("Mcp("));
		allow.push(`Mcp(${CURSOR_SUPERVISOR_NAMESPACE}:contact_supervisor)`);
		const deny = [...(permissions.deny ?? []), ...(input.readOnly ? ["Shell(*)", "Write(**)", "Write(/**)"] : [])];
		fs.writeFileSync(path.join(configDir, "cli-config.json"), JSON.stringify({ version: 1, editor: { vimMode: false }, ...config, ...(input.readOnly ? { approvalMode: "allowlist" } : {}), permissions: { ...permissions, allow, deny } }), { mode: 0o600, flag: "wx" });
		fs.writeFileSync(path.join(pluginDirectory, ".cursor-plugin", "plugin.json"), JSON.stringify({ name: CURSOR_SUPERVISOR_PLUGIN, version: "1.0.0", mcpServers: "./mcp.json" }), { mode: 0o600, flag: "wx" });
		fs.writeFileSync(path.join(pluginDirectory, "mcp.json"), JSON.stringify({ mcpServers: { [CURSOR_SUPERVISOR_PLUGIN]: { command: node, args: ["--experimental-strip-types", server, input.ownerPath] } } }), { mode: 0o600, flag: "wx" });
		if (!execFileSync(input.command, ["--help"], options).includes("--plugin-dir")) throw new Error("Cursor does not document required --plugin-dir support.");
		const replies = execFileSync(node, ["--experimental-strip-types", server, input.ownerPath], { ...options, input: requests.map(value => JSON.stringify(value)).join("\n") + "\n" }).trim().split("\n").map(line => JSON.parse(line));
		if (!replies.some(reply => reply.id === 2 && reply.result?.tools?.some((tool: { name: string; annotations?: { readOnlyHint?: boolean } }) => tool.name === "contact_supervisor" && tool.annotations?.readOnlyHint === false))) throw new Error("Required fixed-parent supervisor transport did not initialize.");
		return { environment, pluginDirectory };
	} catch (error) { fs.rmSync(configDir, { recursive: true, force: true }); fs.rmSync(pluginDirectory, { recursive: true, force: true }); throw error; }
}
