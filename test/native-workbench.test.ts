import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as paneOwner from "../native-host/pane-owner.ts";
import { createNativeWorkbench, nativeInstanceState, NATIVE_WORKBENCH_DIR } from "../src/runs/shared/native-workbench.ts";

test("explicit finish waits admissions, scheduler, supervisor, and exact cleanup; Keep starts a fresh round; Disable blocks admission", async () => {
	const directory = mkdtempSync(join(tmpdir(), "native-workbench-test-"));
	const root = createNativeWorkbench("literal-owner", directory);
	process.env[NATIVE_WORKBENCH_DIR] = directory;
	assert.deepEqual(root.instances(), []);
	const release = root.admit();
	nativeInstanceState("literal-instance-1", "ready", { paneId: "owned-pane-1" });
	let scheduler = true, supervisor = true, cards = 0, wakes = 0;
	const finish = root.finish({
		inspect: signal => paneOwner.inspectOwnedState(root.directory, signal), busy: () => scheduler || supervisor,
		choose: async (title, choices) => {
			assert.equal(wakes, 4);
			assert.equal(title, "WORKBENCH MODE");
			assert.deepEqual(choices, ["Keep WORKBENCH MODE", "Disable WORKBENCH MODE"]);
			cards++; return "Keep WORKBENCH MODE";
		},
		wait: async () => {
			wakes++;
			assert.equal(cards, 0);
			if (wakes === 1) release();
			if (wakes === 2) scheduler = false;
			if (wakes === 3) supervisor = false;
			if (wakes === 4) nativeInstanceState("literal-instance-1", "closed");
		},
	});
	assert.equal(root.finish({ inspect: signal => paneOwner.inspectOwnedState(root.directory, signal), busy: () => false, choose: async () => { throw new Error("duplicate card"); } }), finish);
	assert.throws(() => root.admit(), /finishing/u);
	await finish;
	assert.equal(cards, 1);
	assert.deepEqual(root.state(), { version: 1, sessionId: "literal-owner", task: 1, mode: "enabled", phase: "finished" });
	root.admit()();
	nativeInstanceState("literal-instance-2", "ready", { paneId: "owned-pane-2" });
	assert.deepEqual(root.instances().map(({ instanceId }) => instanceId), ["literal-instance-1", "literal-instance-2"]);
	nativeInstanceState("literal-instance-2", "closed");
	await root.finish({ inspect: signal => paneOwner.inspectOwnedState(root.directory, signal), busy: () => false, choose: async () => { cards++; return "Disable WORKBENCH MODE"; } });
	assert.equal(cards, 2);
	assert.deepEqual(root.state(), { version: 1, sessionId: "literal-owner", task: 2, mode: "disabled", phase: "finished" });
	assert.throws(() => root.admit(), /disabled/u);
	assert.throws(() => nativeInstanceState("literal-instance-3", "preparing"), /disabled/u);
	await root.finish({ inspect: signal => paneOwner.inspectOwnedState(root.directory, signal), busy: () => false, choose: async () => { throw new Error("duplicate disabled card"); } });
	delete process.env[NATIVE_WORKBENCH_DIR];
});

test("cleanup failure never opens the mode card", async () => {
	const root = createNativeWorkbench("literal-failed-owner");
	root.admit()();
	await assert.rejects(root.finish({ inspect: signal => paneOwner.inspectOwnedState(root.directory, signal), busy: () => true, timeoutMs: 1, wait: () => new Promise((resolve) => setTimeout(resolve, 5)), choose: async () => { throw new Error("must not show"); } }), /timed out/u);
	assert.equal(root.state().phase, "active");
});

test("finish rolls back after timeout and retries without duplicating the successful card", async () => {
	const root = createNativeWorkbench("literal-retry-owner");
	root.admit()();
	const file = join(root.directory, "instances", "literal-test-admission.json");
	writeFileSync(file, JSON.stringify({ instanceId: "literal-test-admission", state: "preparing" }));
	let cards = 0;
	const options = { inspect: signal => paneOwner.inspectOwnedState(root.directory, signal), busy: () => false, timeoutMs: 1, wait: () => new Promise<void>(resolve => setTimeout(resolve, 5)), choose: async () => { cards++; return "Keep WORKBENCH MODE"; } };
	await assert.rejects(root.finish(options), /timed out/u);
	assert.equal(cards, 0);
	assert.equal(root.state().phase, "active");
	root.admit()();
	writeFileSync(file, JSON.stringify({ instanceId: "literal-test-admission", state: "rejected" }));
	await root.finish({ ...options, timeoutMs: 300 });
	await root.finish({ inspect: signal => paneOwner.inspectOwnedState(root.directory, signal), busy: () => false, choose: async () => { throw new Error("duplicate card after retry"); } });
	assert.equal(cards, 1);
	assert.equal(root.state().phase, "finished");
	assert.equal(root.state().task, 1);
});

test("OpenAI admission fixture leaves an inherited workbench registry unchanged", () => {
	const root = createNativeWorkbench("literal-test-caller");
	const saved = readFileSync(join(root.directory, "root.json"), "utf8");
	const child = spawnSync(process.execPath, ["--experimental-strip-types", new URL("./native-openai.test.mjs", import.meta.url).pathname], {
		env: { ...process.env, [NATIVE_WORKBENCH_DIR]: root.directory }, encoding: "utf8", timeout: 30000,
	});
	assert.equal(child.status, 0, `${child.error ?? ""}\n${child.stdout}\n${child.stderr}`);
	assert.deepEqual(root.instances(), [], "admission fixture polluted the caller's registry");
	assert.equal(readFileSync(join(root.directory, "root.json"), "utf8"), saved);
});

test("reloading preserves Disable and never overwrites another session's registry", async () => {
	const root = createNativeWorkbench("literal-persistent-owner");
	await root.finish({ inspect: signal => paneOwner.inspectOwnedState(root.directory, signal), busy: () => false, choose: async () => "Disable WORKBENCH MODE" });
	const saved = readFileSync(join(root.directory, "root.json"), "utf8");
	const reloaded = createNativeWorkbench("literal-persistent-owner", root.directory);
	assert.deepEqual(reloaded.state(), { version: 1, sessionId: "literal-persistent-owner", task: 1, mode: "disabled", phase: "finished" });
	assert.throws(() => reloaded.admit(), /disabled/u);
	assert.throws(() => createNativeWorkbench("foreign-owner", root.directory), /identity or state mismatch/u);
	assert.equal(readFileSync(join(root.directory, "root.json"), "utf8"), saved);
	writeFileSync(join(root.directory, "root.json"), JSON.stringify({ ...root.state(), phase: "unrecognized" }));
	assert.throws(() => createNativeWorkbench("literal-persistent-owner", root.directory), /identity or state mismatch/u);
});

test("overlapping runner processes retain independent invocation records until both clean up", async () => {
	const root = createNativeWorkbench("literal-concurrent-owner");
	const workers = ["literal-runner-first", "literal-runner-second"].map((id) => spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
		import { nativeInstanceState } from ${JSON.stringify(new URL("../src/runs/shared/native-workbench.ts", import.meta.url).href)};
		nativeInstanceState(${JSON.stringify(id)}, "ready");
		process.stdout.write("ready\\n");
		process.stdin.once("data", () => { nativeInstanceState(${JSON.stringify(id)}, "closed"); process.exit(0); });
	`], { env: { ...process.env, [NATIVE_WORKBENCH_DIR]: root.directory }, stdio: ["pipe", "pipe", "pipe"] }));
	const exits = workers.map((worker) => new Promise((resolve, reject) => { worker.once("error", reject); worker.once("exit", (code) => code === 0 ? resolve(code) : reject(new Error(`Runner exited ${code}`))); }));
	try {
		await Promise.all(workers.map((worker) => new Promise<void>((resolve, reject) => { worker.once("error", reject); worker.stdout.once("data", () => resolve()); })));
		assert.deepEqual(root.instances().map(({ instanceId, state }) => [instanceId, state]), [["literal-runner-first", "ready"], ["literal-runner-second", "ready"]]);
		let cards = 0;
		const finish = root.finish({ inspect: signal => paneOwner.inspectOwnedState(root.directory, signal), busy: () => false, choose: async () => { cards++; return "Keep WORKBENCH MODE"; } });
		workers[0].stdin.write("close\n"); await exits[0];
		assert.equal(cards, 0);
		assert.deepEqual(root.instances().map(({ state }) => state), ["closed", "ready"]);
		workers[1].stdin.write("close\n"); await exits[1];
		await finish;
		assert.equal(cards, 1);
		assert.deepEqual(root.instances().map(({ state }) => state), ["closed", "closed"]);
	} finally {
		for (const worker of workers) if (worker.exitCode === null) worker.kill();
	}
});

test("an explicit root finish with no children still offers one mode choice", async () => {
	const root = createNativeWorkbench("literal-empty-owner");
	let cards = 0;
	await root.finish({ inspect: signal => paneOwner.inspectOwnedState(root.directory, signal), busy: () => false, choose: async () => { cards++; return "Keep WORKBENCH MODE"; } });
	await root.finish({ inspect: signal => paneOwner.inspectOwnedState(root.directory, signal), busy: () => false, choose: async () => { cards++; return "Disable WORKBENCH MODE"; } });
	assert.equal(cards, 1);
	assert.deepEqual(root.state(), { version: 1, sessionId: "literal-empty-owner", task: 1, mode: "enabled", phase: "finished" });
});

function nativeFixture() {
	const root = createNativeWorkbench("literal-recovery-owner");
	const file = join(root.directory, "instances", "literal-orphan.json");
	const pane = { pane_id: "pane-orphan", terminal_id: "term-orphan", tab_id: "tab-orphan", workspace_id: "ws-orphan", tokens: { "native-child": "literal-orphan" } };
	const identity = { invocation: { instanceId: "literal-orphan" }, pane, pid: 2147483647, shellPid: 2147483646, state: "ready" };
	const stub = join(root.directory, "herdr.mjs");
	const prior = process.env.HERDR_BIN_PATH;
	writeFileSync(stub, `#!${process.execPath}\nconsole.log(JSON.stringify({result:{panes:[]}}));\n`);
	chmodSync(stub, 0o700);
	process.env.HERDR_BIN_PATH = stub;
	const put = (value: unknown) => writeFileSync(file, JSON.stringify(value));
	put({ instanceId: "literal-orphan", state: "ready", identity });
	let cards = 0;
	const options = { busy: () => false, inspect: (signal: AbortSignal) => paneOwner.inspectOwnedState(root.directory, signal), timeoutMs: 1500, choose: async () => { cards++; return "Keep WORKBENCH MODE"; } };
	return { root, file, pane, identity, stub, put, options, cards: () => cards, restore: () => { if (prior === undefined) delete process.env.HERDR_BIN_PATH; else process.env.HERDR_BIN_PATH = prior; } };
}

test("orphan finish fails fast with exact record diagnosis and leaves ownership bytes unchanged", async () => {
	const f = nativeFixture();
	try {
		const before = readFileSync(f.file, "utf8");
		const started = Date.now();
		await assert.rejects(f.root.finish(f.options), error => {
			assert.equal((error as Error).name, "BlockedError");
			assert.match(String(error), /literal-orphan/u);
			assert.ok(String(error).includes(f.file), String(error));
			assert.match(String(error), /unknown|live/u);
			return true;
		});
		assert.ok(Date.now() - started < 2000);
		assert.equal(readFileSync(f.file, "utf8"), before);
		assert.equal(f.root.state().phase, "idle");
		assert.equal(f.root.state().task, 0);
		f.root.admit()();
		assert.equal(f.cards(), 0);
	} finally { f.restore(); }
});

test("ambiguous, foreign, reused PID, invalid, and unavailable probes fail closed without a card", async () => {
	for (const kind of ["live-absent", "foreign-workspace", "foreign-token", "reused", "invalid", "probe-error", "missing-herdr", "invalid-output"]) {
		const f = nativeFixture();
		try {
			f.identity.pid = process.pid;
			f.identity.shellPid = process.pid;
			let reason = kind === "live-absent" ? "live" : "unknown";
			if (kind.startsWith("foreign")) {
				reason = "foreign";
				writeFileSync(f.stub, `#!${process.execPath}\nconsole.log(JSON.stringify({result:{panes:[${JSON.stringify(kind === "foreign-token" ? { ...f.pane, tokens: { "native-child": "another-owner" } } : { ...f.pane, workspace_id: "foreign-ws" })}]}}));\n`);
			}
			if (kind === "reused") {
				Object.assign(f.identity, { cliPid: process.pid, cliStart: "stale-start" });
				writeFileSync(f.stub, `#!${process.execPath}\nconsole.log(JSON.stringify({result:{panes:[${JSON.stringify(f.pane)}]}}));\n`);
			}
			f.put({ instanceId: "literal-orphan", state: "ready", identity: f.identity });
			if (kind === "invalid") { reason = "invalid"; writeFileSync(f.file, "{broken"); }
			if (kind === "probe-error") writeFileSync(f.stub, `#!${process.execPath}\nprocess.exit(3);\n`);
			if (kind === "missing-herdr") process.env.HERDR_BIN_PATH = join(f.root.directory, "missing-herdr");
			if (kind === "invalid-output") writeFileSync(f.stub, `#!${process.execPath}\nconsole.log("not JSON");\n`);
			const before = readFileSync(f.file, "utf8");
			await assert.rejects(f.root.finish(f.options), error => {
				assert.ok(String(error).includes(f.file), `${kind}: ${error}`);
				assert.match(String(error), new RegExp(reason, "u"));
				return true;
			});
			assert.equal(readFileSync(f.file, "utf8"), before);
			assert.equal(f.cards(), 0);
		} finally { f.restore(); }
	}
});

test("matching live ownership settles normally without retirement or bypass", async () => {
	const f = nativeFixture();
	try {
		f.identity.pid = process.pid; f.identity.shellPid = process.pid;
		f.put({ instanceId: "literal-orphan", state: "ready", identity: f.identity });
		writeFileSync(f.stub, `#!${process.execPath}\nconsole.log(JSON.stringify({result:{panes:[${JSON.stringify(f.pane)}]}}));\n`);
		const before = readFileSync(f.file, "utf8");
		await f.root.finish({ ...f.options, wait: async () => {
			assert.equal(f.cards(), 0);
			assert.equal(readFileSync(f.file, "utf8"), before);
			f.put({ instanceId: "literal-orphan", state: "closed" });
		} });
		assert.equal(f.cards(), 1);
		assert.equal(f.root.state().phase, "finished");
	} finally { f.restore(); }
});

test("dead leader does not authorize killing a surviving detached descendant", async () => {
	const f = nativeFixture();
	const leader = spawnSync(process.execPath, ["-e", `
		const { spawn } = require("node:child_process");
		const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
		console.log(JSON.stringify({ leader: process.pid, descendant: child.pid }));
		child.unref();
	`], { encoding: "utf8", timeout: 5000 });
	assert.equal(leader.status, 0, leader.stderr);
	const { leader: deadPid, descendant } = JSON.parse(leader.stdout);
	try {
		assert.throws(() => process.kill(deadPid, 0), { code: "ESRCH" });
		Object.assign(f.identity, { pid: deadPid, cliPid: descendant });
		f.put({ instanceId: "literal-orphan", state: "ready", identity: f.identity });
		const before = readFileSync(f.file, "utf8");
		await assert.rejects(f.root.finish(f.options), /literal-orphan/u);
		assert.equal(process.kill(descendant, 0), true);
		assert.equal(readFileSync(f.file, "utf8"), before);
	} finally { process.kill(descendant, "SIGTERM"); f.restore(); }
});

test("joined participant abort cancels a pending wait, restores admission, and permits one retry card", async () => {
	const root = createNativeWorkbench("literal-abort-owner");
	root.admit()();
	const signal = new AbortController();
	let cards = 0;
	const options = { busy: () => true, inspect: () => ({ kind: "settling" as const, pending: 1 }), timeoutMs: 300, wait: () => new Promise<void>(() => {}), choose: async () => { cards++; return "Keep WORKBENCH MODE"; } };
	const first = root.finish(options);
	assert.equal(root.finish({ ...options, signal: signal.signal }), first);
	signal.abort();
	await assert.rejects(first, /cancel|abort/iu);
	assert.equal(root.state().phase, "active");
	assert.equal(root.state().task, 1);
	root.admit()();
	assert.equal(cards, 0);
	await root.finish({ ...options, busy: () => false, inspect: () => ({ kind: "clear" as const }) });
	await root.finish(options);
	assert.equal(cards, 1);
});

test("choice cancellation and choice deadline roll back idle task count", async () => {
	for (const choose of [async () => undefined, () => new Promise<string>(() => {})]) {
		const root = createNativeWorkbench("literal-choice-owner");
		await assert.rejects(root.finish({ busy: () => false, inspect: () => ({ kind: "clear" }), choose, timeoutMs: 20 }), /choice|cancel|timed out/iu);
		assert.equal(root.state().phase, "idle");
		assert.equal(root.state().task, 0);
		await root.finish({ busy: () => false, inspect: () => ({ kind: "clear" }), choose: async () => "Keep WORKBENCH MODE" });
		assert.equal(root.state().task, 1);
	}
});

test("abort during choice and reloaded finishing both restore usable same-task state", async () => {
	const initial = createNativeWorkbench("literal-reloaded-owner");
	writeFileSync(join(initial.directory, "root.json"), JSON.stringify({ ...initial.state(), task: 7, phase: "finishing" }));
	const root = createNativeWorkbench("literal-reloaded-owner", initial.directory);
	const controller = new AbortController();
	await assert.rejects(root.finish({ busy: () => false, inspect: () => ({ kind: "clear" }), signal: controller.signal, timeoutMs: 300, choose: () => { controller.abort(); return new Promise<string>(() => {}); } }), /cancel|abort/iu);
	assert.equal(root.state().phase, "active");
	assert.equal(root.state().task, 7);
	root.admit()();
});

test("a competing writer during the card forces rollback without overwriting its row", async () => {
	const f = nativeFixture();
	try {
		f.put({ instanceId: "literal-orphan", state: "closed" });
		let competingBytes = "";
		await assert.rejects(f.root.finish({ ...f.options, choose: async () => {
			f.put({ instanceId: "literal-orphan", state: "ready", identity: f.identity });
			competingBytes = readFileSync(f.file, "utf8");
			return "Disable WORKBENCH MODE";
		} }), /literal-orphan/u);
		assert.equal(readFileSync(f.file, "utf8"), competingBytes);
		assert.equal(f.root.state().mode, "enabled");
		assert.equal(f.root.state().phase, "idle");
	} finally { f.restore(); }
});

test("empty and identity-less registries never require a herdr binary and report pending counts", async () => {
	const f = nativeFixture();
	try {
		process.env.HERDR_BIN_PATH = join(f.root.directory, "missing-herdr");
		f.put({ instanceId: "literal-orphan", state: "preparing" });
		const statuses: unknown[] = [];
		await f.root.finish({ ...f.options, report: status => statuses.push(status), wait: async () => f.put({ instanceId: "literal-orphan", state: "closed" }) });
		assert.deepEqual(statuses, [{ admissions: 0, pending: 1, blockers: [] }, { admissions: 0, pending: 0, blockers: [] }, { admissions: 0, pending: 0, blockers: [] }]);
		assert.equal(f.cards(), 1);
	} finally { f.restore(); }
});

test("one inspection samples pane list once for multiple owned rows", () => {
	const f = nativeFixture();
	try {
		const second = "literal-second";
		const secondPane = { ...f.pane, pane_id: "pane-second", tokens: { "native-child": second } };
		f.identity.pid = process.pid; f.identity.shellPid = process.pid;
		f.put({ instanceId: "literal-orphan", state: "ready", identity: f.identity });
		writeFileSync(join(f.root.directory, "instances", `${second}.json`), JSON.stringify({ instanceId: second, state: "ready", identity: { ...f.identity, invocation: { instanceId: second }, pane: secondPane } }));
		const calls = join(f.root.directory, "probe-calls");
		writeFileSync(f.stub, `#!${process.execPath}\nimport { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(calls)}, "list\\n"); console.log(JSON.stringify({result:{panes:${JSON.stringify([f.pane, secondPane])}}}));\n`);
		assert.deepEqual(paneOwner.inspectOwnedState(f.root.directory, new AbortController().signal), { kind: "settling", pending: 2 });
		assert.equal(readFileSync(calls, "utf8"), "list\n");
	} finally { f.restore(); }
});

for (const state of ["settled", "allocated"] as const) {
	test(`finish waits for active ${state} ownership transitions before diagnosis`, async () => {
		for (const barrier of ["admission", "busy"] as const) {
			const f = nativeFixture();
			const release = barrier === "admission" ? f.root.admit() : () => {};
			let busy = barrier === "busy", waits = 0, inspections = 0;
			const statuses: unknown[] = [];
			try {
				f.identity.state = state;
				f.identity.shellPid = process.pid;
				if (state === "allocated") {
					writeFileSync(f.stub, `#!${process.execPath}\nconsole.log(JSON.stringify({result:{panes:[${JSON.stringify({ ...f.pane, tokens: {} })}]}}));\n`);
				}
				f.put({ instanceId: "literal-orphan", state, identity: { ...f.identity, pid: state === "allocated" ? undefined : f.identity.pid } });
				const before = readFileSync(f.file, "utf8");
				await f.root.finish({ ...f.options,
					busy: () => busy,
					inspect: signal => { inspections++; return f.options.inspect(signal); },
					report: status => statuses.push(status),
					wait: async () => {
						waits++;
						assert.equal(f.cards(), 0);
						assert.equal(inspections, 0);
						assert.equal(readFileSync(f.file, "utf8"), before);
						assert.throws(() => f.root.admit(), /finishing/u);
						f.put({ instanceId: "literal-orphan", state: "closed" });
						release(); busy = false;
					},
				});
				assert.equal(waits, 1, `${state} with ${barrier}`);
				assert.equal(f.cards(), 1);
				assert.equal(f.root.state().phase, "finished");
				assert.deepEqual(f.root.instances(), [{ instanceId: "literal-orphan", state: "closed" }]);
				assert.deepEqual(statuses[0], { admissions: barrier === "admission" ? 1 : 0, pending: undefined, blockers: [] });
			} finally { release(); f.restore(); }
		}
	});
}

test("pane lifecycle publishes one uniform sidebar identity and drops metadata after close", () => {
	const directory = mkdtempSync(join(tmpdir(), "pane-metadata-"));
	const calls = join(directory, "calls.log");
	const stub = join(directory, "herdr");
	writeFileSync(stub, `#!${process.execPath}\nconst fs = require("node:fs");\nfs.appendFileSync(process.env.PI_WORKBENCH_HERDR_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");\nif (process.argv[3] !== "report-agent") process.stdout.write("{}");\n`, { mode: 0o755 });
	const previous = {
		bin: process.env.HERDR_BIN_PATH, log: process.env.PI_WORKBENCH_HERDR_LOG,
		dir: process.env.PI_NATIVE_WORKBENCH_DIR, evidence: process.env.PI_NATIVE_CHILD_EVIDENCE,
	};
	createNativeWorkbench("literal-owner", directory);
	process.env.HERDR_BIN_PATH = stub;
	process.env.PI_WORKBENCH_HERDR_LOG = calls;
	process.env.PI_NATIVE_WORKBENCH_DIR = directory;
	delete process.env.PI_NATIVE_CHILD_EVIDENCE;
	try {
		const record = {
			invocation: { instanceId: "abcdef12-3456", agent: "Comment Sicko" },
			pane: { pane_id: "w2:pX", terminal_id: "term-stub", tab_id: "w2:t1", workspace_id: "w2" },
			shellPid: 1, state: "allocated" as const, label: "cursor · Auto",
		};
		paneOwner.logNativePane(record);
		paneOwner.logNativePane({ ...record, state: "ready" });
		paneOwner.logNativePane({ ...record, state: "settled" });
		paneOwner.logNativePane({ ...record, state: "closed" });

		const args = readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
		const metadata = args.filter(call => call[1] === "report-metadata");
		const agents = args.filter(call => call[1] === "report-agent");
		assert.equal(metadata.length, 3, "only live states publish metadata");
		assert.deepEqual(metadata[0].slice(0, 6), ["pane", "report-metadata", "w2:pX", "--source", "pi-native-child", "--token"]);
		assert.ok(metadata[0].includes("native-child=abcdef12-3456"), "ownership token still published");
		assert.ok(metadata[0].includes("cursor · Auto"), "harness and model reach the sidebar");
		assert.deepEqual(agents.map(call => call.at(-1)), ["working", "working", "done"]);
		assert.equal(agents[0][6], "comment-sicko-abcdef", "agent names are sanitized and unique");

		process.env.HERDR_BIN_PATH = "/bin/false";
		paneOwner.logNativePane({ ...record, state: "settled" });
	} finally {
		if (previous.bin === undefined) delete process.env.HERDR_BIN_PATH; else process.env.HERDR_BIN_PATH = previous.bin;
		if (previous.log === undefined) delete process.env.PI_WORKBENCH_HERDR_LOG; else process.env.PI_WORKBENCH_HERDR_LOG = previous.log;
		if (previous.dir === undefined) delete process.env.PI_NATIVE_WORKBENCH_DIR; else process.env.PI_NATIVE_WORKBENCH_DIR = previous.dir;
		if (previous.evidence !== undefined) process.env.PI_NATIVE_CHILD_EVIDENCE = previous.evidence;
	}
});
