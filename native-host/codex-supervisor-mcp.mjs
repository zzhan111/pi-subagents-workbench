import * as fs from "node:fs";
import * as path from "node:path";
import { peerPaths } from "./peer-paths.mjs";
process.env.JITI_ALIAS = JSON.stringify(peerPaths);
// Pi leaves typebox out of an installed checkout, so every peer must come from the native host's own packages.
process.env.PI_ASYNC_NATIVE_RUNNER = "1";
await import("../runner-peer-preload.mjs");
const { Check } = await import("typebox/value");
const { createNativeSupervisorTool } = await import("../src/intercom/native-supervisor-channel.ts");
const { writePrivateAtomicJson } = await import("../src/shared/atomic-json.ts");

const [metadataPath] = process.argv.slice(2);
if (!metadataPath || !path.isAbsolute(metadataPath)) throw new Error("Expected an absolute owner metadata path.");
const stat = fs.lstatSync(metadataPath);
if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077 || stat.size > 65536 || fs.realpathSync(metadataPath) !== metadataPath) throw new Error("Supervisor metadata must be a private, canonical owner file.");
const metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
if (!metadata || typeof metadata !== "object" || !path.isAbsolute(metadata.channelDir ?? "") || typeof metadata.runId !== "string" || !metadata.runId || typeof metadata.agent !== "string" || !metadata.agent || !Number.isInteger(metadata.childIndex) || metadata.childIndex < 0 || typeof metadata.orchestratorSessionId !== "string" || !metadata.orchestratorSessionId) throw new Error("Invalid supervisor owner metadata.");
const channel = fs.lstatSync(metadata.channelDir);
if (!channel.isDirectory() || channel.uid !== process.getuid() || channel.mode & 0o077 || fs.realpathSync(metadata.channelDir) !== metadata.channelDir) throw new Error("Supervisor channel must be a private, canonical owner directory.");
const tool = createNativeSupervisorTool(metadata);
const calls = new Map();
let initialized = false;
let closed = false;
const send = (id, result, error) => {
	if (!closed) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, ...(error ? { error } : { result }) }) + "\n");
};
async function dispatch(message) {
	if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") { send(null, null, { code: -32600, message: "Invalid JSON-RPC request." }); return; }
	const { id, method, params } = message;
	if (method === "notifications/cancelled") { calls.get(params?.requestId)?.abort(); return; }
	if (id === undefined) return;
	if (!(typeof id === "string" || Number.isSafeInteger(id))) { send(null, null, { code: -32600, message: "Invalid request ID." }); return; }
	if (calls.has(id)) { send(id, null, { code: -32600, message: "Duplicate active request ID." }); return; }
	if (method === "initialize") {
		if (initialized || typeof params?.protocolVersion !== "string") { send(id, null, { code: -32602, message: "Invalid initialization." }); return; }
		initialized = true;
		send(id, { protocolVersion: ["2024-11-05", "2025-03-26", "2025-06-18"].includes(params.protocolVersion) ? params.protocolVersion : "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "pi-native-supervisor", version: "1.0.0" } });
		return;
	}
	if (!initialized) { send(id, null, { code: -32000, message: "Initialize first." }); return; }
	if (method === "ping") { send(id, {}); return; }
	if (method === "tools/list") {
		// An interactive run has no init event to show that its program reached this server.
		try { writePrivateAtomicJson(path.join(path.dirname(metadataPath), "supervisor-ready.json"), { pid: process.pid }); }
		catch { console.error("Supervisor readiness could not be saved."); }
		send(id, { tools: [{ name: tool.name, description: tool.description, inputSchema: tool.parameters, annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: false } }] });
		return;
	}
	if (method !== "tools/call") { send(id, null, { code: -32601, message: "Method not found." }); return; }
	if (params?.name !== tool.name || !Check(tool.parameters, params?.arguments)) { send(id, null, { code: -32602, message: "Invalid supervisor tool arguments." }); return; }
	if (calls.size >= 16) { send(id, null, { code: -32000, message: "Too many pending requests." }); return; }
	const controller = new AbortController();
	calls.set(id, controller);
	try {
		const result = await tool.execute(String(id), params.arguments, controller.signal);
		// Evidence failure must not turn an answered decision into a tool error.
		try { writePrivateAtomicJson(path.join(path.dirname(metadataPath), "last-tool-result.json"), { id, arguments: params.arguments, ...result }); }
		catch { console.error("Supervisor evidence could not be saved."); }
		const text = result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
		send(id, { content: result.content, ...(result.details ? { structuredContent: { ...result.details, text } } : {}) });
	} catch (error) {
		send(id, { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] });
	} finally { calls.delete(id); }
}
let buffer = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
	buffer = Buffer.concat([buffer, chunk]);
	for (;;) {
		const end = buffer.indexOf(10);
		if (end < 0) break;
		const line = buffer.subarray(0, end);
		buffer = buffer.subarray(end + 1);
		if (line.length > 1024 * 1024) { send(null, null, { code: -32600, message: "Request exceeded byte limit." }); process.stdin.destroy(); return; }
		let message;
		try { message = JSON.parse(line.toString("utf8")); }
		catch { send(null, null, { code: -32700, message: "Invalid JSON." }); continue; }
		void dispatch(message).catch(() => { send(message?.id ?? null, null, { code: -32603, message: "Internal supervisor error." }); });
	}
	if (buffer.length > 1024 * 1024) { send(null, null, { code: -32600, message: "Request exceeded byte limit." }); process.stdin.destroy(); }
});
process.stdin.on("close", () => {
	closed = true;
	for (const controller of calls.values()) controller.abort();
});
