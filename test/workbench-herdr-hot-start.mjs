// Operator-authorized, zero-paid-model check in a new real Herdr tab. Never controls existing panes.
// PI_WORKBENCH_HERDR_VERIFY=1 PI_BIN=<compiled or npm pi> node test/workbench-herdr-hot-start.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
assert.equal(process.env.PI_WORKBENCH_HERDR_VERIFY, "1", "Explicit isolated Herdr verification opt-in required");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const evidence = mkdtempSync(join(tmpdir(), "wb-herdr-"));
const agent = join(evidence, "agent"), cwd = join(evidence, "workspace"), logPath = join(evidence, "hot.jsonl");
mkdirSync(join(agent, "agents"), { recursive: true });
mkdirSync(join(agent, "extensions", "subagent"), { recursive: true });
mkdirSync(cwd);
writeFileSync(join(agent, "extensions", "subagent", "config.json"), JSON.stringify({ asyncByDefault: false, forceTopLevelAsync: false, defaultSubagentContext: "fresh", maxSubagentSpawnsPerSession: 8 }));
for (const [name, model] of [["hot-probe", "hot-start/fixture"], ["native-probe", "openai/gpt-6.1-sol"]]) {
	writeFileSync(join(agent, "agents", `${name}.md`), `---\nname: ${name}\ndescription: local deterministic verification\nmodel: ${model}\ntools: read\n---\nReturn the requested fixture text.\n`);
}
const herdr = (...args) => {
	const reply = execFileSync("herdr", args, { encoding: "utf8", timeout: 15000 });
	if (!reply.trim()) return {};
	const data = JSON.parse(reply);
	assert.ok(!data.error, JSON.stringify(data));
	return data.result;
};
const quote = text => `'${text.replaceAll("'", "'\\''")}'`;
const log = () => existsSync(logPath) ? readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
const wait = async (predicate, label, timeout = 60000) => {
	const end = Date.now() + timeout;
	while (Date.now() < end) {
		const result = predicate();
		if (result) return result;
		await new Promise(resolve => setTimeout(resolve, 100));
	}
	throw new Error(`Timed out: ${label}. Evidence: ${evidence}`);
};
let requests = 0;
const server = createServer((request, response) => {
	let body = "";
	request.on("data", chunk => { body += chunk; });
	request.on("end", () => {
		requests++;
		writeFileSync(join(evidence, `http-${requests}.json`), body);
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		const chunk = (delta, finish_reason = null, usage) => response.write(`data: ${JSON.stringify({ id: "fixture-completion", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason }], ...(usage ? { usage } : {}) })}\n\n`);
		chunk({ role: "assistant", content: "NATIVE-PROBE-COMPLETE" });
		chunk({}, "stop", { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 });
		response.end("data: [DONE]\n\n");
	});
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
let tab, main, foreign, sentinel, sentinelStart;
const pane = id => herdr("pane", "get", id).pane;
const processes = id => herdr("pane", "process-info", "--pane", id).process_info;
const startTime = pid => readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1).split(" ")[19];
const records = () => {
	const state = log().filter(entry => entry.type === "state" && entry.registry).at(-1);
	if (!state) return [];
	return readdirSync(join(state.registry, "instances")).filter(name => name.endsWith(".json")).map(name => JSON.parse(readFileSync(join(state.registry, "instances", name), "utf8")));
};
try {
	const created = herdr("tab", "create", "--workspace", process.env.HERDR_WORKSPACE_ID ?? "w2", "--cwd", cwd, "--label", "workbench-76-zero-model", "--no-focus");
	tab = created.tab; main = created.root_pane;
	foreign = herdr("pane", "split", main.pane_id, "--direction", "right", "--ratio", "0.5", "--cwd", cwd, "--no-focus").pane;
	herdr("pane", "run", foreign.pane_id, `sh -c ${quote(`echo $$ > ${quote(join(evidence, "sentinel.pid"))}; echo FOREIGN-WORK-PRESERVED; exec sleep 600`)}`);
	await wait(() => existsSync(join(evidence, "sentinel.pid")), "foreign sentinel pid");
	sentinel = Number(readFileSync(join(evidence, "sentinel.pid"), "utf8")); sentinelStart = startTime(sentinel);
	const foreignGeometry = herdr("pane", "layout", "--pane", main.pane_id).layout.panes.find(p => p.pane_id === foreign.pane_id);
	const env = { PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_TELEMETRY: "0", TMPDIR: evidence,
		HERDR_ENV: "1", HERDR_PANE_ID: main.pane_id, HERDR_TAB_ID: tab.tab_id, HERDR_WORKSPACE_ID: main.workspace_id,
		PI_WORKBENCH_HOT_START_LOG: logPath, PI_WORKBENCH_FIXTURE_URL: `http://127.0.0.1:${server.address().port}/v1` };
	const unset = Object.keys(process.env).filter(key => /^(PI_SUBAGENT_|PI_INTERCOM_|PI_NATIVE_)/u.test(key));
	const command = ["env", ...unset.flatMap(key => ["-u", key]), ...Object.entries(env).map(([key, value]) => `${key}=${value}`), process.env.PI_BIN ?? join(root, "native-host/node_modules/.bin/pi"),
		"--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-context-files", "--offline", "--no-approve", "--session-dir", join(evidence, "sessions"),
		"--extension", join(root, "index.ts"), "--extension", join(root, "test/support/workbench-hot-start-fixture.ts")].map(quote).join(" ");
	herdr("pane", "run", main.pane_id, command);
	await wait(() => log().find(entry => entry.type === "session_start"), "pi startup", 240000);
	const send = text => { herdr("pane", "send-text", main.pane_id, text); herdr("pane", "send-keys", main.pane_id, "enter"); };
	writeFileSync(join(evidence, "before.txt"), execFileSync("herdr", ["pane", "read", main.pane_id, "--source", "recent-unwrapped"], { encoding: "utf8" }));
	send("run-child");
	await wait(() => log().find(entry => entry.type === "provider-call" && entry.prompt.includes("old-generation-child")), "old foreground child streaming");
	assert.equal(log().some(entry => entry.type === "settled"), false);
	send("/workbench");
	send("/hot-probe-state wait-switched");
	await wait(() => log().find(entry => entry.type === "state" && entry.backend), "workbench switched while old child active");
	await wait(() => log().find(entry => entry.type === "settled"), "old child and parent complete");
	const legacyLog = log();
	const oldResult = legacyLog.find(entry => entry.type === "message-end" && entry.message.role === "toolResult" && entry.message.toolName === "subagent");
	assert.match(JSON.stringify(oldResult), /hot-start-token-47/);
	assert.ok(legacyLog.findIndex(entry => entry.type === "state" && entry.backend) < legacyLog.indexOf(oldResult), "factory switches before the old result is delivered");
	assert.ok(!oldResult.message.isError, JSON.stringify(oldResult));
	send("run-native");
	await wait(() => requests > 0, "native child reaches localhost provider", 120000);
	await wait(() => log().filter(entry => entry.type === "settled").length === 2, "native task and parent complete", 120000);
	const nativeResult = log().filter(entry => entry.type === "message-end" && entry.message.role === "toolResult" && entry.message.toolName === "subagent").at(-1);
	assert.match(JSON.stringify(nativeResult), /NATIVE-PROBE-COMPLETE/);
	assert.ok(!nativeResult.message.isError, JSON.stringify(nativeResult));
	assert.equal(requests, 1, "one native child provider request, no resend");
	assert.equal(records().length, 1, "one invocation allocated through the native backend");
	assert.equal(records()[0].state, "closed", "owned native pane cleaned automatically");
	assert.equal(pane(foreign.pane_id).terminal_id, foreign.terminal_id);
	assert.equal(startTime(sentinel), sentinelStart, "foreign process preserved");
	assert.deepEqual(herdr("pane", "layout", "--pane", main.pane_id).layout.panes.find(p => p.pane_id === foreign.pane_id), foreignGeometry);
	assert.deepEqual(herdr("pane", "list").panes.filter(p => p.tab_id === tab.tab_id).map(p => p.pane_id).sort(), [main.pane_id, foreign.pane_id].sort());
	writeFileSync(join(evidence, "after.txt"), execFileSync("herdr", ["pane", "read", main.pane_id, "--source", "recent-unwrapped"], { encoding: "utf8" }));
	writeFileSync(join(evidence, "PASS.json"), JSON.stringify({ pi: process.env.PI_BIN, tab, main, foreign, requests, records: records(), evidence }, null, 2));
	console.log(`PASS: real Herdr TUI hot-switch, legacy child, native child, foreign process and geometry. Evidence: ${evidence}`);
} finally {
	await new Promise(resolve => server.close(resolve));
	if (main) {
		// No inputs to any pre-existing pane. Give only this test parent an orderly keyboard exit.
		try {
			herdr("pane", "send-keys", main.pane_id, "ctrl+d");
			await wait(() => processes(main.pane_id).foreground_processes.every(p => p.pid === processes(main.pane_id).shell_pid), "test parent exits", 15000);
		} catch (error) { console.error(`Test parent retained for inspection: ${main.pane_id}: ${error}`); }
	}
	if (sentinel && existsSync(`/proc/${sentinel}`) && startTime(sentinel) === sentinelStart && readFileSync(`/proc/${sentinel}/cmdline`, "utf8").startsWith("sleep\0")) {
		process.kill(sentinel, "SIGTERM");
		try { await wait(() => processes(foreign.pane_id).foreground_processes.every(p => p.pid === processes(foreign.pane_id).shell_pid), "test sentinel exits", 15000); }
		catch (error) { console.error(`Test sentinel pane retained: ${foreign.pane_id}: ${error}`); }
	}
	if (tab && main && foreign) {
		const members = herdr("pane", "list").panes.filter(p => p.tab_id === tab.tab_id);
		if (members.length === 2 && members.every(p => [main, foreign].some(owned => owned.pane_id === p.pane_id && owned.terminal_id === p.terminal_id)) && members.every(p => processes(p.pane_id).foreground_processes.every(proc => proc.pid === processes(p.pane_id).shell_pid))) herdr("tab", "close", tab.tab_id);
		else console.error(`Uncertain/active test tab retained: ${tab.tab_id}. Evidence: ${evidence}`);
	}
}
