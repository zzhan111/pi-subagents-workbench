import { homedir } from "node:os";
import assert from "node:assert/strict";
import { archiveMatrixResponses, verifyMatrixResponses } from "./support/native-matrix-evidence.mjs";
import { spawn, execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

if (process.env.PI_NATIVE_MATRIX !== "1") throw new Error("Set PI_NATIVE_MATRIX=1 to authorize eight bounded original-role Codex read/review tasks in test-owned native panes.");
const root = resolve(import.meta.dirname, "..");
const scratch = mkdtempSync(join(root, ".checkpoint", "dynamic-v6-"));
const agentDir = join(scratch, "agent"), cwd = join(scratch, "workspace");
mkdirSync(join(agentDir, "agents"), { recursive: true });
mkdirSync(join(agentDir, "extensions", "subagent"), { recursive: true });
mkdirSync(cwd);
const sourceAgentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
for (const name of ["models.json", "models-store.json", "auth.json"]) if (existsSync(join(sourceAgentDir, name))) copyFileSync(join(sourceAgentDir, name), join(agentDir, name));
copyFileSync(join(process.env.PSTACK_PACKAGE_ROOT ?? join(root, "verification-tools/node_modules/@mccune1224/pi-pstack"), "agents", "poteto-agent.md"), join(agentDir, "agents", "poteto-agent.md"));
copyFileSync(join(root, "agents", "reviewer.md"), join(agentDir, "agents", "reviewer.md"));
writeFileSync(join(agentDir, "extensions", "subagent", "config.json"), JSON.stringify({ asyncByDefault: false, forceTopLevelAsync: false, defaultSubagentContext: "fresh", maxSubagentDepth: 3, maxSubagentSpawnsPerSession: 10 }));
writeFileSync(join(cwd, "review-input.js"), "export const discounted = (subtotal, discountPercent) => subtotal * (1 - discountPercent);\n");
const herdr = (...args) => JSON.parse(execFileSync("herdr", args, { encoding: "utf8", timeout: 10000 })).result;
const inventory = () => herdr("pane", "list").panes.map(({ pane_id, terminal_id, tab_id, workspace_id, focused }) => ({ pane_id, terminal_id, tab_id, workspace_id, focused }));
const before = inventory();
const main = before.find(({ pane_id }) => pane_id === process.env.HERDR_PANE_ID);
assert.ok(main);
const records = () => existsSync(join(scratch, "instances.jsonl")) ? readFileSync(join(scratch, "instances.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
const env = { ...process.env };
for (const key of Object.keys(env)) if (/^(PI_SUBAGENT_|PI_INTERCOM_|PI_NATIVE_WORKBENCH_DIR$)/u.test(key)) delete env[key];
Object.assign(env, { PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_TELEMETRY: "0", PI_SUBAGENT_LOCAL_BACKEND_MODULE: join(root, "native-host", "backend.ts"), PI_NATIVE_CHILD_EVIDENCE: join(scratch, "instances.jsonl"), PI_NATIVE_MATRIX_RESPONSE: join(scratch, "responses.jsonl"), PI_NATIVE_MATRIX_STAGE: join(scratch, "stage"), PI_NATIVE_WORKBENCH_DIR: join(scratch, "registry") });
writeFileSync(join(scratch, "before.json"), JSON.stringify(before, null, 2));
console.log(`Evidence: ${scratch}`);
const child = spawn(process.env.PI_BIN ?? "pi", ["--mode", "rpc", "--model", "openai-codex/gpt-6.1-sol", "--no-session", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-context-files", "--offline", "--no-approve", "--extension", join(root, "index.ts"), "--extension", join(root, "test/support/native-dynamic-matrix.ts")], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
let buffer = "", stderr = "", stage = "startup", cards = 0, choice = "Keep WORKBENCH MODE", monitorFailure;
const counts = new Map(), commands = new Map(), terminals = new Set();
const send = (value) => child.stdin.write(JSON.stringify(value) + "\n");
child.stdin.on("error", () => {});
child.stdout.on("data", (chunk) => {
	appendFileSync(join(scratch, "stdout.jsonl"), chunk);
	buffer += chunk;
	let newline;
	while ((newline = buffer.indexOf("\n")) >= 0) {
		const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
		let value; try { value = JSON.parse(line); } catch { continue; }
		if (value.type === "response" && commands.has(value.id)) { const pending = commands.get(value.id); commands.delete(value.id); value.success === false ? pending.reject(new Error(JSON.stringify(value))) : pending.resolve(value); }
		if (value.type === "extension_ui_request" && value.method === "select") {
			try {
				assert.equal(value.title, "WORKBENCH MODE");
				assert.deepEqual(value.options, ["Keep WORKBENCH MODE", "Disable WORKBENCH MODE"]);
				const latest = new Map(records().map((record) => [record.invocation.instanceId, record]));
				assert.ok([...latest.values()].every(({ state }) => state === "closed"));
				assert.deepEqual(inventory(), before);
				cards++;
				appendFileSync(join(scratch, "cards.jsonl"), JSON.stringify({ stage, value, choice, instances: [...latest.keys()], inventory: inventory() }) + "\n");
				send({ type: "extension_ui_response", id: value.id, value: choice });
			} catch (error) { monitorFailure = error; child.kill("SIGTERM"); }
		}
	}
});
child.stderr.on("data", (chunk) => { stderr += chunk; appendFileSync(join(scratch, "stderr.log"), chunk); });
const exited = new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", (code) => { for (const pending of commands.values()) pending.reject(monitorFailure ?? new Error(`Owner exited ${code}: ${stderr}`)); commands.clear(); resolve(code); }); });
const command = (message) => new Promise((resolve, reject) => {
	const id = `matrix-${commands.size}-${Date.now()}`;
	const timer = setTimeout(() => { commands.delete(id); reject(new Error(`Timeout for ${message}`)); }, 280000);
	commands.set(id, { resolve: (value) => { clearTimeout(timer); resolve(value); }, reject: (error) => { clearTimeout(timer); reject(error); } });
	send({ id, type: "prompt", message });
});
const monitor = setInterval(() => {
	try {
		const current = inventory();
		const latest = new Map(records().map((record) => [record.invocation.instanceId, record]));
		const newPanes = current.filter((pane) => !before.some((prior) => prior.pane_id === pane.pane_id));
		assert.deepEqual(current.filter((pane) => before.some((prior) => prior.pane_id === pane.pane_id)), before);
		assert.ok(newPanes.length <= (stage === "pair" || stage === "async" ? 2 : stage === "startup" ? 0 : 1));
		for (const pane of newPanes) {
			const record = [...latest.values()].find((record) => record.pane.pane_id === pane.pane_id);
			if (!record) continue;
			assert.equal(pane.terminal_id, record.pane.terminal_id);
			assert.equal(pane.tab_id, main.tab_id); assert.equal(pane.workspace_id, main.workspace_id);
			if (record.state === "ready") {
				writeFileSync(join(scratch, `${pane.pane_id.replaceAll(":", "_")}.terminal.txt`), execFileSync("herdr", ["pane", "read", pane.pane_id, "--source", "recent", "--lines", "120"], { encoding: "utf8", timeout: 10000 }));
				terminals.add(pane.pane_id);
			}
		}
		counts.set(stage, Math.max(counts.get(stage) ?? 0, newPanes.length));
		appendFileSync(join(scratch, "inventory.jsonl"), JSON.stringify({ stage, count: newPanes.length, panes: current, states: [...latest.values()].map(({ invocation, state }) => ({ instanceId: invocation.instanceId, state })) }) + "\n");
	} catch (error) { monitorFailure = error; clearInterval(monitor); child.kill("SIGTERM"); }
}, 250);
const archiveEvidence = () => {
	const responses = existsSync(env.PI_NATIVE_MATRIX_RESPONSE) ? readFileSync(env.PI_NATIVE_MATRIX_RESPONSE, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
	archiveMatrixResponses(scratch, responses);
	const source = join(process.env.TMPDIR ?? "/tmp", `pi-subagents-uid-${process.getuid()}`, "artifacts");
	mkdirSync(join(scratch, "artifacts"), { recursive: true });
	const runIds = new Set(records().map(({ invocation }) => invocation.runId));
	if (existsSync(source)) for (const name of readdirSync(source)) if ([...runIds].some((runId) => name.startsWith(`${runId}_`))) copyFileSync(join(source, name), join(scratch, "artifacts", name));
	return responses;
};
const deadline = setTimeout(() => child.kill("SIGTERM"), 1200000);
try {
	await command("/native-matrix startup");
	assert.deepEqual(inventory(), before);
	stage = "single"; await command("/native-matrix single");
	stage = "pair"; await command("/native-matrix pair");
	stage = "reviewer"; await command("/native-matrix reviewer");
	choice = "Keep WORKBENCH MODE"; await command("/workbench-finish");
	await command("/workbench-finish"); assert.equal(cards, 1);
	stage = "fresh"; await command("/native-matrix fresh");
	await command("/workbench-finish"); assert.equal(cards, 2);
	stage = "async"; await command("/native-matrix async");
	choice = "Disable WORKBENCH MODE"; await command("/workbench-finish");
	await command("/workbench-finish"); assert.equal(cards, 3);
	child.stdin.end();
	const code = await exited;
	const responses = archiveEvidence();
	if (monitorFailure) throw monitorFailure;
	assert.equal(code, 0, stderr);
	const all = records(), ready = all.filter(({ state }) => state === "ready");
	verifyMatrixResponses(scratch, responses);
	assert.equal(ready.length, 8);
	assert.equal(new Set(ready.map(({ invocation }) => invocation.instanceId)).size, 8);
	assert.equal(new Set(ready.map(({ pane }) => pane.pane_id)).size, 8);
	assert.equal(new Set(ready.map(({ sessionId }) => sessionId)).size, 8);
	assert.deepEqual(ready.map(({ invocation }) => invocation.agent).sort(), ["poteto-agent", "poteto-agent", "poteto-agent", "poteto-agent", "poteto-agent", "poteto-agent", "reviewer", "reviewer"]);
	assert.equal(counts.get("single"), 1); assert.equal(counts.get("pair"), 2); assert.equal(counts.get("reviewer"), 1); assert.equal(counts.get("fresh"), 1); assert.equal(counts.get("async"), 2);
	assert.equal(terminals.size, 8);
	for (const record of ready) {
		assert.equal(all.filter(({ invocation }) => invocation.instanceId === record.invocation.instanceId).at(-1).state, "closed");
		assert.throws(() => process.kill(record.pid, 0), { code: "ESRCH" });
		assert.equal(existsSync(record.descriptorPath), false);
		const source = join(process.env.TMPDIR ?? "/tmp", `pi-subagents-uid-${process.getuid()}`, "artifacts");
		const files = readdirSync(source).filter((name) => name.startsWith(`${record.invocation.runId}_`));
		mkdirSync(join(scratch, "artifacts"), { recursive: true });
		for (const name of files) copyFileSync(join(source, name), join(scratch, "artifacts", name));
		const metadata = files.filter((name) => name.endsWith("_meta.json")).map((name) => JSON.parse(readFileSync(join(source, name), "utf8")));
		assert.equal(metadata.length, 1, record.invocation.runId);
		assert.equal(metadata[0].exitCode, 0, JSON.stringify(metadata[0]));
		assert.ok(metadata[0].usage.turns > 0);
		assert.match(metadata[0].model, /^openai-codex\/gpt-6\.1-sol(?::[a-z]+)?$/u);
		const transcriptName = files.find((name) => name.endsWith("_transcript.jsonl"));
		assert.ok(transcriptName);
		const transcript = readFileSync(join(source, transcriptName), "utf8");
		assert.match(transcript, /"toolName":"read"/u);
		assert.match(transcript, /"toolName":"contact_supervisor"/u);
		assert.match(transcript, /Supervisor progress update queued/u);
		assert.match(transcript, /80/u);
	}
	assert.deepEqual(inventory(), before);
	assert.equal(JSON.parse(readFileSync(join(scratch, "registry", "root.json"), "utf8")).mode, "disabled");
	writeFileSync(join(scratch, "PASS.json"), JSON.stringify({ counts: Object.fromEntries(counts), cards, ready, responses }, null, 2));
	console.log("PASS: original-role foreground and async workflow native panes, exact concurrency and cleanup, fresh contexts, supported Keep/Disable UI.");
} catch (error) {
	writeFileSync(join(scratch, "FAIL.txt"), error instanceof Error ? error.stack ?? error.message : String(error));
	try { archiveEvidence(); } catch (archiveError) { writeFileSync(join(scratch, "archive-error.txt"), String(archiveError)); }
	throw error;
} finally { clearInterval(monitor); clearTimeout(deadline); if (child.exitCode === null) child.kill("SIGTERM"); writeFileSync(join(scratch, "after.json"), JSON.stringify(inventory(), null, 2)); }
