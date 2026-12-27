import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-codex-mcp-"));
const channelDir = path.join(dir, "channel");
fs.mkdirSync(channelDir, { mode: 0o700 });
const metadataPath = path.join(dir, "owner.json");
fs.writeFileSync(metadataPath, JSON.stringify({ channelDir, runId: "mcp-test-run", agent: "codex-exec", childIndex: 0, orchestratorSessionId: "mcp-test-root" }), { mode: 0o600 });
const child = spawn(process.execPath, ["--experimental-strip-types", path.join(root, "native-host/codex-supervisor-mcp.mjs"), metadataPath], { env: { ...process.env, PI_INTERCOM_ASK_TIMEOUT_MS: "1500" }, stdio: ["pipe", "pipe", "pipe"] });
const exited = once(child, "exit");
const pending = new Map();
let stderr = "";
child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-8192); });
createInterface({ input: child.stdout }).on("line", (line) => {
	const value = JSON.parse(line);
	pending.get(value.id)?.(value);
});
let sequence = 0;
function rpc(method, params) {
	const id = ++sequence;
	const result = new Promise((resolve, reject) => {
		const timeout = setTimeout(() => { pending.delete(id); reject(new Error(`MCP timeout: ${method}; ${stderr}`)); }, 8000);
		pending.set(id, (value) => { clearTimeout(timeout); pending.delete(id); resolve(value); });
	});
	child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
	return { id, result };
}
async function requestFile(message) {
	for (let i = 0; i < 150; i++) {
		const files = fs.existsSync(path.join(channelDir, "requests")) ? fs.readdirSync(path.join(channelDir, "requests")) : [];
		for (const name of files) {
			const file = path.join(channelDir, "requests", name);
			const data = JSON.parse(fs.readFileSync(file, "utf8"));
			if (data.message === message) return { file, data };
		}
		await delay(20);
	}
	throw new Error(`Missing native supervisor request: ${message}; ${stderr}`);
}
function call(reason, message, extra = {}) { return rpc("tools/call", { name: "contact_supervisor", arguments: { reason, message, ...extra } }); }
try {
	assert.equal((await rpc("tools/list", {}).result).error.code, -32000);
	assert.equal((await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "probe", version: "1" } }).result).result.protocolVersion, "2025-03-26");
	const tools = (await rpc("tools/list", {}).result).result.tools;
	assert.deepEqual(tools.map((tool) => tool.name), ["contact_supervisor"]);
	assert.deepEqual(tools[0].annotations, { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: false });
	assert.equal((await call("need_decision", "invalid-target", { runId: "foreign" }).result).error.code, -32602);
	assert.equal((await call("need_decision", "invalid-session", { orchestratorSessionId: "foreign-root" }).result).error.code, -32602);
	const blocked = call("need_decision", "choose-a");
	const request = await requestFile("choose-a");
	assert.equal(request.data.runId, "mcp-test-run");
	assert.equal(request.data.orchestratorSessionId, "mcp-test-root");
	assert.equal(request.data.expectsReply, true);
	assert.equal(request.data.toolCallId, String(blocked.id));
	let settled = false;
	blocked.result.then(() => { settled = true; });
	const replyFile = path.join(channelDir, "replies", `${request.data.id}.json`);
	fs.writeFileSync(replyFile, JSON.stringify({ type: "subagent.supervisor.reply", requestId: "wrong", message: "WRONG" }), { mode: 0o600 });
	await delay(350);
	assert.equal(settled, false, "An unrelated reply must not settle the tool call.");
	fs.writeFileSync(replyFile, JSON.stringify({ type: "subagent.supervisor.reply", requestId: request.data.id, message: "ALLOW-A" }));
	const blockedResult = (await blocked.result).result;
	assert.equal(blockedResult.content[0].text, "**Reply from supervisor:**\nALLOW-A");
	assert.equal(blockedResult.structuredContent.requestId, request.data.id);
	assert.equal(blockedResult.structuredContent.reason, "need_decision");
	assert.equal(blockedResult.structuredContent.text, "**Reply from supervisor:**\nALLOW-A");
	const scFirstVisible = typeof blockedResult.structuredContent.text === "string" ? blockedResult.structuredContent.text : JSON.stringify(blockedResult.structuredContent);
	assert.equal(scFirstVisible.includes("ALLOW-A"), true);
	const auditPath = path.join(dir, "last-tool-result.json");
	const audit = JSON.parse(fs.readFileSync(auditPath, "utf8"));
	assert.equal(audit.details.requestId, request.data.id); assert.equal(audit.id, blocked.id);
	assert.equal(audit.content[0].text, "**Reply from supervisor:**\nALLOW-A");
	assert.equal(audit.details.text, undefined, "domain details stay metadata-only");
	assert.equal(fs.statSync(auditPath).mode & 0o777, 0o600);
	const progress = await call("progress_update", "progress-only").result;
	assert.equal(progress.result.structuredContent.delivered, true);
	assert.equal(progress.result.structuredContent.text, "Supervisor progress update queued.");
	assert.equal((await requestFile("progress-only")).data.expectsReply, false);
	const interview = call("interview_request", "structured-question");
	const interviewRequest = await requestFile("structured-question");
	fs.writeFileSync(path.join(channelDir, "replies", `${interviewRequest.data.id}.json`), JSON.stringify({ type: "subagent.supervisor.reply", requestId: interviewRequest.data.id, message: '{"choice":"A"}' }), { mode: 0o600 });
	const interviewResult = (await interview.result).result;
	assert.deepEqual(interviewResult.structuredContent.structuredReply, { choice: "A" });
	assert.equal(interviewResult.structuredContent.text, "**Reply from supervisor:**\n{\"choice\":\"A\"}");
	fs.unlinkSync(auditPath); fs.mkdirSync(auditPath);
	assert.equal((await call("progress_update", "audit-io-failure").result).result.structuredContent.delivered, true, "Evidence I/O must not change a successful tool result.");
	fs.rmdirSync(auditPath);
	const cancelled = call("need_decision", "cancel-me");
	const cancelRequest = await requestFile("cancel-me");
	child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: cancelled.id } }) + "\n");
	assert.equal((await cancelled.result).result.isError, true);
	assert.equal(fs.existsSync(cancelRequest.file), false);
	const expired = call("need_decision", "expire-me");
	const expiredRequest = await requestFile("expire-me");
	assert.match((await expired.result).result.content[0].text, /Timed out/);
	assert.equal(fs.existsSync(expiredRequest.file), false);
	console.log("PASS: MCP uses the original Pi supervisor tool; blocking, correlated replies, structured interviews, progress, cancellation, timeout and owner-bound arguments. Zero model calls.");
} finally {
	child.stdin.end();
	const stopped = await Promise.race([exited.then(() => true), delay(2000).then(() => false)]);
	if (!stopped) { child.kill("SIGTERM"); await exited; }
	fs.rmSync(dir, { recursive: true, force: true });
}
