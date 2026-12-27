// Issue #101: on a real remote Herdr, Codex tasks that ran a tool sometimes never settled.
// 1. Every Herdr RPC opens its own connection through the SSH StreamLocal forward, and one occasionally
//    closes or times out while the event subscription stays up. The monitor only reads, so a blip is retried.
// 2. The monitor took words like "Running" anywhere in the transcript for Codex still being busy.
// 3. Codex wraps a long submitted task in its transcript; the monitor looked for it line by line, unwrapped.
import assert from "node:assert/strict";
import { test } from "node:test";
import { HerdrTransportError } from "../src/runs/shared/herdr-connection.ts";
import { createHerdrExternalAdapterLaunch, HerdrExternalSession } from "../src/runs/shared/herdr-external-adapters.ts";

const cwd = "/home/u/wt", paneId = "w1:p1", terminalId = "t1", agentName = "codex-test", task = "Reply with OK101.";
const ready = "› Ask Codex to do anything";

function fakeRun(failures: (method: string, monitoring: boolean) => boolean, answer = "• OK101", submitted = task, shown = `› ${submitted}`) {
	let now = 0, promptedAt: number | undefined;
	const clock = { now: () => now, wait: async (ms: number) => { now += ms; } };
	const status = () => promptedAt === undefined ? "idle" : now - promptedAt < 20_000 ? "working" : "done";
	const screen = () => promptedAt === undefined ? ready : status() === "working" ? `${shown}\n\n• Working (6s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close\n\n${ready}` : `${shown}\n\n${answer}\n\n  Worked for 33s • 10:14 PM\n\n${ready}`;
	const calls: string[] = [];
	const client = {
		async call(method: string) {
			calls.push(method);
			if (failures(method, promptedAt !== undefined)) throw new HerdrTransportError(`Herdr RPC '${method}' timed out.`);
			const agent = { name: agentName, agent: "codex", terminal_id: terminalId, pane_id: paneId, interactive_ready: true, agent_status: status() };
			if (method === "agent.get") return { type: "agent_info", agent };
			if (method === "agent.prompt") { promptedAt = now; return { type: "agent_prompted", agent }; }
			if (method === "pane.process_info") return { type: "pane_process_info", process_info: { pane_id: paneId, foreground_processes: [{ pid: 4242, name: "codex", cwd, argv0: "codex" }] } };
			if (method === "pane.read") return { type: "pane_read", read: { pane_id: paneId, source: status() === "working" ? "visible" : "recent_unwrapped", text: screen() } };
			throw new Error(`unexpected ${method}`);
		},
	};
	const launch = createHerdrExternalAdapterLaunch({ adapter: "codex-exec", remoteRuntimeDir: "/tmp/run-01234567" });
	const owner = {
		agentName, terminalId, owned: { paneId, workspaceId: "w1" }, machine: { id: "m1", cwd }, startedArgv: ["codex", ...launch.args],
		connection: { client }, snapshot: { connection: "connected" }, cleaned: 0, async cleanup() { this.cleaned++; },
	};
	const binary = "/usr/local/bin/codex", preflight = { version: { binary, args: ["--version"], status: 0, stdout: "codex-cli 0.154.0", stderr: "" }, help: { binary, args: ["--help"], status: 0, stdout: "", stderr: "" } };
	const session = new HerdrExternalSession(owner as never, launch, preflight, async () => { throw new Error("no reconnect in this test"); });
	const settle = () => session.promptAndSettle({ runId: "r1", requestId: "q1", task: submitted, cwd, nativeSessionId: launch.nativeSessionId } as never, { timeoutMs: 120_000, clock });
	return { settle, owner, calls };
}

test("a healthy run settles", async () => {
	const run = fakeRun(() => false);
	assert.match((await run.settle()).output, /OK101/);
});

for (const method of ["pane.read", "agent.get", "pane.process_info"]) {
	test(`one transient ${method} failure while monitoring does not fail the run`, async () => {
		let failed = 0;
		const run = fakeRun((m, monitoring) => monitoring && m === method && failed++ === 0);
		assert.match((await run.settle()).output, /OK101/);
		assert.equal(failed > 0, true, "the fault was injected");
	});
}

test("a transport that keeps failing still fails the run instead of waiting forever", async () => {
	const run = fakeRun((m, monitoring) => monitoring && m === "pane.read");
	await assert.rejects(run.settle(), HerdrTransportError);
	assert.ok(run.calls.filter((m) => m === "pane.read").length <= 6, "retries are bounded");
});

test("prompt submission is not retried", async () => {
	let prompts = 0;
	const run = fakeRun((m) => m === "agent.prompt" && ++prompts === 1);
	await assert.rejects(run.settle(), /prompt settlement is unresolved/);
	assert.equal(run.calls.filter((m) => m === "agent.prompt").length, 1);
});

// The model's own narration stays in the transcript; only Codex's status line means it is still busy.
// From a live run that settled only by luck: "• Running sleep 25 once." kept the monitor waiting until timeout.
for (const narration of ["• Running sleep 25 once.", "• Thinking about it, the answer is short.", "• Working on it…", "• All tests are running green now."]) {
	test(`a finished run settles although its transcript says: ${narration}`, async () => {
		const run = fakeRun(() => false, `${narration}\n\n• Ran sleep 25\n  └ (no output)\n\n• OK101`);
		assert.match((await run.settle()).output, /OK101/);
	});
}

test("Codex's status line still keeps the run open when Herdr already reports done", async () => {
	for (const line of ["• Working (6s • esc to interrupt)", "◦ Thinking (12s • ctrl+c to interrupt)", "• Working (3m 2s)"]) {
		const run = fakeRun(() => false, `• OK101\n\n${line}`);
		await assert.rejects(run.settle(), /remained ambiguous until timeout/, line);
	}
});

// Codex wraps the submission at the pane width and indents continuation lines, as on the live screen.
const long = "First write the sentence `Running sleep 25 now.` as a progress update, then run the shell command `sleep 25` once, then reply with exactly the single word OK101. Do not read or edit files.";
const wrapped = "› First write the sentence `Running sleep 25 now.` as a progress update, then run the shell command `sleep 25` once,\n  then reply with exactly the single word OK101. Do not read or edit files.";

test("a long task that Codex wraps on screen still settles", async () => {
	const run = fakeRun(() => false, "• Running sleep 25 now.\n\n• OK101", long, wrapped);
	const { output } = await run.settle();
	assert.match(output, /OK101/);
	assert.doesNotMatch(output, /reply with exactly/, "the task itself is not part of the answer");
});

test("a multi-line task, shown with indented continuation lines, still settles", async () => {
	for (const [submitted, shown] of [["Line one.\nLine two.", "› Line one.\n  Line two."], ["Para one.\n\nPara two.", "› Para one.\n\n  Para two."]]) {
		const run = fakeRun(() => false, "• OK101", submitted, shown);
		assert.match((await run.settle()).output, /OK101/, submitted);
	}
});

test("a different task on screen is not taken for ours", async () => {
	const run = fakeRun(() => false, "• OK101", long, "› First write the sentence `Running sleep 25 now.` as a progress update,\n  then do something else entirely.");
	await assert.rejects(run.settle(), /remained ambiguous until timeout/);
});
