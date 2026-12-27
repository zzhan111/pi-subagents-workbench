import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Real pi RPC host + deterministic streaming provider: /workbench must hot-start during
// model streaming and tool execution without reload, cancellation, resend, or lost output.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const stubHerdr = join(root, "test/support/stub-herdr.mjs");
const fixture = join(root, "test/support/workbench-hot-start-fixture.ts");
const piBin = process.env.PI_BIN ?? join(root, "native-host/node_modules/.bin/pi");
// Must match test/support/workbench-hot-start-fixture.ts (loaded by pi, not by node).
const HOT_START_TEXT = Array.from({ length: 48 }, (_, index) => `hot-start-token-${index}`).join(" ");
const HOT_START_FOLLOW_UP = "hot-start-follow-up-complete";
chmodSync(stubHerdr, 0o755);
// One TMPDIR for both pi hosts so the second reuses pi's jiti transpile cache (a cold load can take a minute).
const harnessRoot = mkdtempSync(join(tmpdir(), "pi-wb-hot-"));

function startPi(name) {
	const scratch = mkdtempSync(join(harnessRoot, `${name}-`));
	const agentDir = join(scratch, "agent");
	const cwd = join(scratch, "workspace");
	const logPath = join(scratch, "hot.jsonl");
	mkdirSync(join(agentDir, "extensions", "subagent"), { recursive: true });
	mkdirSync(cwd);
	mkdirSync(join(agentDir, "agents"));
	writeFileSync(join(agentDir, "agents", "hot-probe.md"), "---\nname: hot-probe\ndescription: deterministic fixture child\nmodel: hot-start/fixture\ntools: read\n---\nReturn the fixture answer.\n");
	writeFileSync(join(agentDir, "extensions", "subagent", "config.json"), JSON.stringify({
		asyncByDefault: false, forceTopLevelAsync: false, defaultSubagentContext: "fresh", maxSubagentSpawnsPerSession: 8,
	}));
	const env = { ...process.env };
	for (const key of Object.keys(env)) if (/^(HERDR_|PI_SUBAGENT_|PI_INTERCOM_|PI_NATIVE_)/u.test(key)) delete env[key];
	Object.assign(env, {
		PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_TELEMETRY: "0",
		PI_WORKBENCH_HOT_START_LOG: logPath, PI_WORKBENCH_RELOAD_LOG: join(scratch, "reload.jsonl"),
		PI_WORKBENCH_HERDR_LOG: join(scratch, "herdr.jsonl"),
		HERDR_ENV: "1", HERDR_PANE_ID: `pane-${name}`, HERDR_TAB_ID: `tab-${name}`, HERDR_WORKSPACE_ID: `ws-${name}`,
		HERDR_BIN_PATH: stubHerdr, TMPDIR: harnessRoot,
	});
	const child = spawn(piBin, [
		"--mode", "rpc", "--no-extensions", "--no-mcp", "--no-skills",
		"--no-prompt-templates", "--no-context-files", "--offline", "--no-approve",
		"--session-dir", join(scratch, "sessions"),
		"--extension", join(root, "test/support/workbench-test-entry.ts"),
		"--extension", fixture,
	], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
	const events = [];
	let buffer = "";
	let stderr = "";
	const waiters = new Set();
	const sample = (event) => ({ at: performance.now(), event });
	child.stdout.on("data", (chunk) => {
		buffer += chunk;
		let index;
		while ((index = buffer.indexOf("\n")) >= 0) {
			const line = buffer.slice(0, index);
			buffer = buffer.slice(index + 1);
			if (!line.trim()) continue;
			try { events.push(sample(JSON.parse(line))); } catch { continue; }
			for (const waiter of [...waiters]) waiter();
		}
	});
	child.stderr.on("data", (chunk) => { stderr += chunk; });
	child.stdin.on("error", () => {});
	const timeout = setTimeout(() => child.kill("SIGKILL"), 300000);
	const pi = {
		scratch, events,
		get stderr() { return stderr; },
		send(id, payload) { child.stdin.write(JSON.stringify({ id, ...payload }) + "\n"); },
		waitFor(predicate, label, ms = 20000) {
			return new Promise((resolveWait, reject) => {
				const deadline = setTimeout(() => { waiters.delete(check); reject(new Error(`Timed out waiting for ${label}. Evidence: ${scratch}\n${stderr}`)); }, ms);
				const check = () => {
					const found = events.find(({ event }) => predicate(event));
					if (!found) return;
					clearTimeout(deadline);
					waiters.delete(check);
					resolveWait(found);
				};
				waiters.add(check);
				check();
			});
		},
		async request(id, payload, ms) {
			pi.send(id, payload);
			return (await pi.waitFor((event) => event.type === "response" && event.id === id, `response ${id}`, ms)).event;
		},
		log() {
			try { return readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)); } catch { return []; }
		},
		async state(label, ms) {
			await pi.request(`state-${label}`, { type: "prompt", message: `/hot-probe-state ${label}` }, ms);
			const entry = pi.log().find((value) => value.type === "state" && value.label === label);
			assert.ok(entry, `state ${label} logged`);
			return entry;
		},
		async close() {
			child.stdin.end();
			const { code, signal } = await new Promise((resolveWait, reject) => {
				child.on("error", reject);
				child.on("exit", (exitCode, exitSignal) => resolveWait({ code: exitCode, signal: exitSignal }));
			});
			clearTimeout(timeout);
			writeFileSync(join(scratch, "stdout.jsonl"), events.map(({ event }) => JSON.stringify(event)).join("\n"));
			writeFileSync(join(scratch, "stderr.log"), stderr);
			assert.equal(code, 0, `pi exited ${code ?? signal}. stderr=${stderr}`);
		},
		kill() { clearTimeout(timeout); child.kill("SIGKILL"); },
	};
	return pi;
}

const isDelta = (event) => event.type === "message_update" && event.assistantMessageEvent?.type === "text_delta";
const agentEnds = (pi) => pi.events.filter(({ event }) => event.type === "agent_end").length;

function streamedText(pi, from, to) {
	return pi.events.slice(from, to).filter(({ event }) => isDelta(event)).map(({ event }) => event.assistantMessageEvent.delta).join("");
}

function finalAssistantTexts(pi, from) {
	const ends = pi.events.slice(from).filter(({ event }) => event.type === "message_end" && event.message?.role === "assistant");
	return ends.map(({ event }) => event.message.content.filter((part) => part.type === "text").map((part) => part.text).join(""));
}

/** Largest gap between consecutive text deltas, in ms, within the event window. */
function maxDeltaGap(pi, from, to) {
	const times = pi.events.slice(from, to).filter(({ event }) => isDelta(event)).map(({ at }) => at);
	let gap = 0;
	for (let index = 1; index < times.length; index++) gap = Math.max(gap, times[index] - times[index - 1]);
	return { gap, deltas: times.length };
}

function assertNoCancellation(pi, from) {
	for (const { event } of pi.events.slice(from)) {
		if (event.type === "message_end" && event.message?.role === "assistant") {
			assert.notEqual(event.message.stopReason, "aborted", "active request must not be cancelled");
			assert.notEqual(event.message.stopReason, "error", `active request must not fail: ${event.message.errorMessage}`);
		}
	}
}

const metrics = {};

async function streamingScenario() {
	const pi = startPi("stream");
	try {
		const before = await pi.state("before", 240000);
		assert.equal(before.backend, null);
		assert.equal(before.commands.includes("workbench-finish"), false);
		// Control: the same fixture stream without /workbench, for the output-gap comparison.
		const controlStart = pi.events.length;
		assert.equal((await pi.request("control", { type: "prompt", message: "stream a control answer" })).success, true);
		await pi.waitFor(() => agentEnds(pi) >= 1, "control stream completion");
		assert.equal(streamedText(pi, controlStart, pi.events.length), HOT_START_TEXT);
		const control = maxDeltaGap(pi, controlStart, pi.events.length);
		const callsBefore = pi.log().filter((entry) => entry.type === "provider-call").length;
		const start = pi.events.length;
		assert.equal((await pi.request("stream", { type: "prompt", message: "stream a long answer" })).success, true);
		await pi.waitFor(isDelta, "first streamed delta");
		assert.equal(agentEnds(pi), 1, "fixture must still be streaming when /workbench runs");

		// Injected failures mid-stream (before and after the env switch): explicit error, backend
		// restored, stream continues, and a later /workbench retry succeeds.
		for (const mode of ["failure", "attach-failure"]) {
			await pi.request(`fail-${mode}`, { type: "prompt", message: `/workbench-test ${mode}` });
			const failed = readFileSync(join(pi.scratch, "reload.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)).find((entry) => entry.mode === mode);
			assert.ok(failed?.error, `${mode}: failed hot start must report an explicit error`);
			assert.doesNotMatch(failed.error, /must not reload/u, `${mode}: hot start must not reload`);
			assert.equal(failed.backend, null, `${mode}: failed hot start must restore backend selection`);
			const notified = pi.events.some(({ event }) => event.type === "extension_ui_request" && event.method === "notify" && /did not start/u.test(event.message ?? ""));
			assert.ok(notified, `${mode}: user sees a failure notice`);
		}
		assert.equal(agentEnds(pi), 1, "failures did not end the streaming turn");

		const issued = performance.now();
		const activation = await pi.request("activate", { type: "prompt", message: "/workbench" });
		const settled = performance.now();
		assert.equal(activation.success, true, `/workbench response: ${JSON.stringify(activation)}`);
		assert.equal(agentEnds(pi), 1, "active response must still be running after hot start");
		const during = await pi.state("during");
		assert.equal(during.idle, false, "hot start completed while the parent was busy");
		assert.ok(during.backend?.endsWith("/native-host/backend.ts"), `backend enabled during stream: ${JSON.stringify(during)}`);
		assert.ok(during.registry, "native registry directory exported");
		assert.ok(during.commands.includes("workbench-finish"), "/workbench-finish registered without reload");
		assert.ok(during.tools.includes("workbench_finish"), "workbench_finish active without reload");
		assert.equal(during.sessionId, before.sessionId, "session identity preserved");

		await pi.request("again", { type: "prompt", message: "/workbench" });
		const repeated = await pi.state("repeated");
		assert.equal(repeated.backend, during.backend, "repeat activation is idempotent");

		await pi.waitFor(() => agentEnds(pi) >= 2, "streamed response completion");
		const end = pi.events.length;
		assertNoCancellation(pi, start);
		assert.equal(streamedText(pi, start, end), HOT_START_TEXT, "streamed deltas neither lost nor duplicated");
		assert.deepEqual(finalAssistantTexts(pi, start), [HOT_START_TEXT], "one complete assistant message");
		const calls = pi.log().filter((entry) => entry.type === "provider-call");
		assert.equal(calls.length - callsBefore, 1, "original model request issued exactly once");
		assert.deepEqual(pi.log().filter((entry) => entry.type === "session_start").map((entry) => entry.reason), ["startup"], "no reload or restart");
		const { gap, deltas } = maxDeltaGap(pi, start, end);
		metrics.stream = { activationMs: +(settled - issued).toFixed(1), maxDeltaGapMs: +gap.toFixed(1), deltas, controlMaxDeltaGapMs: +control.gap.toFixed(1), controlDeltas: control.deltas };

		const followStart = pi.events.length;
		assert.equal((await pi.request("follow", { type: "prompt", message: "follow-up after hot start" })).success, true);
		await pi.waitFor(() => agentEnds(pi) >= 3, "follow-up completion");
		assert.deepEqual(finalAssistantTexts(pi, followStart), [HOT_START_FOLLOW_UP]);
		const followCall = pi.log().filter((entry) => entry.type === "provider-call").at(-1);
		assert.ok(followCall.tools.includes("workbench_finish"), "next request carries workbench tools");
		assert.ok(followCall.tools.includes("subagent"), "ordinary subagent tool remains");
		const after = await pi.state("after");
		assert.equal(after.sessionId, before.sessionId);
		assert.ok(after.backend?.endsWith("/native-host/backend.ts"));
		await pi.close();
		return pi.scratch;
	} catch (error) {
		pi.kill();
		throw error;
	}
}

async function toolScenario() {
	const pi = startPi("tool");
	try {
		const before = await pi.state("before", 240000);
		const start = pi.events.length;
		assert.equal((await pi.request("tool", { type: "prompt", message: "run-tool then answer" })).success, true);
		await pi.waitFor((event) => event.type === "tool_execution_start" && event.toolName === "hot_probe_sleep", "tool execution start");
		const issued = performance.now();
		const activation = await pi.request("activate", { type: "prompt", message: "/workbench" });
		const settled = performance.now();
		assert.equal(activation.success, true);
		const during = await pi.state("during");
		assert.ok(during.backend?.endsWith("/native-host/backend.ts"), `backend enabled during tool: ${JSON.stringify(during)}`);
		assert.equal(pi.log().some((entry) => entry.type === "tool-end"), false, "tool still running when hot start finished");
		await pi.waitFor((event) => event.type === "agent_end", "tool turn completion");
		assertNoCancellation(pi, start);
		const log = pi.log();
		assert.deepEqual(log.filter((entry) => entry.type === "tool-start").map((entry) => entry.execution), [1], "tool executed exactly once");
		assert.deepEqual(log.filter((entry) => entry.type === "tool-end").map((entry) => entry.execution), [1]);
		const calls = log.filter((entry) => entry.type === "provider-call");
		assert.equal(calls.length, 2, "one tool-call request and one result request");
		assert.ok(calls[1].toolResults.some((text) => text.includes("hot-probe-sleep-done-1")), "tool result entered the original session");
		assert.deepEqual(finalAssistantTexts(pi, start).at(-1), HOT_START_TEXT);
		assert.deepEqual(log.filter((entry) => entry.type === "session_start").map((entry) => entry.reason), ["startup"]);
		const after = await pi.state("after");
		assert.equal(after.sessionId, before.sessionId);
		metrics.tool = { activationMs: +(settled - issued).toFixed(1) };
		await pi.close();
		return pi.scratch;
	} catch (error) {
		pi.kill();
		throw error;
	}
}

async function childScenario() {
	const pi = startPi("child");
	try {
		await pi.state("before", 240000);
		await pi.request("start-child", { type: "prompt", message: "run-child" });
		await pi.waitFor(event => event.type === "tool_execution_start" && event.toolName === "subagent", "foreground child starts");
		const waitLog = async predicate => {
			const deadline = Date.now() + 30000;
			while (Date.now() < deadline) {
				const entry = pi.log().find(predicate);
				if (entry) return entry;
				await new Promise(resolve => setTimeout(resolve, 25));
			}
			assert.fail(`fixture log timed out: ${JSON.stringify(pi.log())}`);
		};
		await waitLog(entry => entry.type === "provider-call" && entry.prompt.includes("old-generation-child"));
		assert.equal(agentEnds(pi), 0, "foreground child is live at hot switch");
		const activation = await pi.request("activate", { type: "prompt", message: "/workbench" });
		assert.equal(activation.success, true, JSON.stringify(activation));
		assert.ok((await pi.state("during-child")).backend?.endsWith("/native-host/backend.ts"));
		await pi.waitFor(event => event.type === "agent_end", "legacy child and parent completion");
		const result = pi.events.find(({ event }) => event.type === "message_end" && event.message?.role === "toolResult" && event.message.toolName === "subagent");
		assert.ok(result, "old child result reaches the parent");
		assert.match(JSON.stringify(result), /hot-start-token-47/);
		assertNoCancellation(pi, 0);
		await pi.close();
		return pi.scratch;
	} catch (error) { pi.kill(); throw error; }
}

try {
	const childEvidence = await childScenario();
	const streamEvidence = await streamingScenario();
	const toolEvidence = await toolScenario();
	console.log(`METRICS ${JSON.stringify(metrics)}`);
	console.log(`PASS: workbench hot-start harness. Artifacts: ${streamEvidence} ${toolEvidence} ${childEvidence}`);
} catch (error) {
	console.error(`FAIL: workbench hot-start harness. ${JSON.stringify(metrics)}`);
	throw error;
}
