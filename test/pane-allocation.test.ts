import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createNativeWorkbench } from "../src/runs/shared/native-workbench.ts";
import { allocateOwned, closeOwned, rejectUnallocated } from "../native-host/pane-owner.ts";
import { withHerdrPaneAllocationLock } from "../src/runs/shared/herdr-placed-run.ts";
import { planGrid, verifyGeometry } from "../native-host/pane-grid.ts";
import { load, save, rpc, snapshot } from "./support/grid-herdr.mjs";

const owner = fileURLToPath(new URL("../native-host/pane-owner.ts", import.meta.url));
const stub = fileURLToPath(new URL("./support/grid-herdr.mjs", import.meta.url));

test("allocator serializes OS processes, retains failed allocations, recovers scratch, and closes idempotently", async () => {
	const saved = { ...process.env };
	const directory = mkdtempSync(join(tmpdir(), "grid-allocation-"));
	const agent = join(directory, "agent"); mkdirSync(agent, { mode: 0o700 });
	createNativeWorkbench("grid-owner", join(directory, "registry"));
	Object.assign(process.env, { PI_GRID_STUB_STATE: join(directory, "state.json"), PI_CODING_AGENT_DIR: agent, PI_NATIVE_WORKBENCH_DIR: join(directory, "registry"), HERDR_BIN_PATH: stub, HERDR_PANE_ID: "main", HERDR_TAB_ID: "tab", HERDR_WORKSPACE_ID: "workspace", HERDR_SOCKET_PATH: join(directory, "herdr.sock") });
	save({ area: { x: 0, y: 0, width: 133, height: 35 }, counter: 0, scratch: 0, calls: [], panes: { main: { pane_id: "main", terminal_id: "main-terminal", tab_id: "tab", workspace_id: "workspace" } }, trees: { tab: { type: "pane", pane_id: "main" } } });
	const server = createServer(socket => {
		let buffer = "";
		socket.on("data", data => {
			buffer += data;
			if (!buffer.includes("\n")) return;
			const request = JSON.parse(buffer.split("\n")[0]);
			try { socket.end(JSON.stringify({ id: request.id, result: rpc(request.method, request.params) }) + "\n"); }
			catch (error) { socket.end(JSON.stringify({ id: request.id, error: { message: String(error) } }) + "\n"); }
		});
	});
	await new Promise<void>(resolve => server.listen(process.env.HERDR_SOCKET_PATH, resolve));
	const row = (id: string) => JSON.parse(readFileSync(join(directory, "registry", "instances", `${id}.json`), "utf8"));
	const worker = (id: string) => new Promise<void>((resolve, reject) => {
		const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `import {allocateOwned} from ${JSON.stringify(owner)}; await allocateOwned({instanceId:${JSON.stringify(id)}},process.cwd());`], { env: process.env });
		let output = ""; child.stderr.on("data", data => output += data);
		child.on("error", reject); child.on("exit", code => code === 0 ? resolve() : reject(new Error(output)));
	});
	try {
		await Promise.all([worker("grid-instance-001"), worker("grid-instance-002")]);
		let state = load(); state.injectMoveAfterSplit = true; save(state);
		await assert.rejects(allocateOwned({ instanceId: "grid-instance-003" }, directory), /injected move failure/);
		rejectUnallocated("grid-instance-003");
		assert.equal(row("grid-instance-003").state, "allocated");
		assert.equal(row("grid-instance-003").identity.pane.terminal_id, "terminal-3");
		const stagedTabs = Object.keys(load().trees).filter(name => name !== "tab");
		assert.equal(stagedTabs.length, 1);
		assert.match(stagedTabs[0], /^scratch-\d+$/);
		await allocateOwned({ instanceId: "grid-instance-004" }, directory);
		state = load();
		assert.deepEqual(Object.keys(state.trees), ["tab"]);
		const records = [1, 2, 3, 4].map(i => row(`grid-instance-00${i}`).identity);
		assert.deepEqual(records.map(r => r.pane.terminal_id).sort(), ["terminal-1", "terminal-2", "terminal-3", "terminal-4"]);
		verifyGeometry(snapshot(state), "main", records.map(r => r.pane.pane_id), planGrid(state.area, "main", records.map(r => r.pane.pane_id)));
		assert.deepEqual(snapshot(state).panes.map(p => [p.pane_id, p.rect]), [
			["main", { x: 0, y: 0, width: 67, height: 35 }],
			[records[0].pane.pane_id, { x: 67, y: 0, width: 33, height: 18 }],
			[records[2].pane.pane_id, { x: 67, y: 18, width: 33, height: 17 }],
			[records[1].pane.pane_id, { x: 100, y: 0, width: 33, height: 18 }],
			[records[3].pane.pane_id, { x: 100, y: 18, width: 33, height: 17 }],
		]);
		const beforeHostGuard = load().calls.length;
		await assert.rejects(closeOwned({ ...records[0], pid: process.pid }), /before its host exits/);
		assert.equal(load().calls.length, beforeHostGuard);
		state = load(); state.panes[records[0].pane.pane_id].tokens["native-child"] = "foreign-token"; save(state);
		await assert.rejects(closeOwned(records[0]), /ownership drift/);
		assert.equal(load().panes[records[0].pane.pane_id].terminal_id, records[0].pane.terminal_id);
		state = load(); state.panes[records[0].pane.pane_id].tokens["native-child"] = "grid-instance-001"; save(state);
		await closeOwned(records[1]);
		await closeOwned(records[1]);
		assert.equal(row("grid-instance-002").state, "closed");
		for (const i of [3, 0, 2]) await closeOwned(records[i]);
		assert.deepEqual(snapshot(load()).panes, [{ pane_id: "main", rect: { x: 0, y: 0, width: 133, height: 35 } }]);
		state = load(); state.panes.foreign = { pane_id: "foreign", terminal_id: "foreign-terminal", tab_id: "tab", workspace_id: "workspace" }; save(state);
		state.trees.tab = { type: "split", direction: "right", ratio: 0.6, first: { type: "pane", pane_id: "main" }, second: { type: "pane", pane_id: "foreign" } }; save(state);
		const foreign = snapshot(state).panes.find(p => p.pane_id === "foreign");
		const callsBefore = state.calls.length;
		const first = await allocateOwned({ instanceId: "grid-instance-005" }, directory);
		const second = await allocateOwned({ instanceId: "grid-instance-006" }, directory);
		assert.equal(load().counter, 6);
		assert.deepEqual(snapshot(load()).panes.find(p => p.pane_id === "foreign"), foreign);
		await closeOwned(first);
		await closeOwned(second);
		assert.deepEqual(snapshot(load()).panes.find(p => p.pane_id === "foreign"), foreign);
		assert.equal(load().panes.foreign.terminal_id, "foreign-terminal");
		assert.ok(load().calls.slice(callsBefore).every(call => !["move", "run", "send-keys"].includes(call[1]) && call[0] !== "layout.set_split_ratio"));
		assert.deepEqual(Object.keys(load().panes).sort(), ["foreign", "main"]);
	} finally {
		await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
	}
});

test("stale scratch journal recovers after an out-of-band scratch tab close", async () => {
	const saved = { ...process.env };
	const directory = mkdtempSync(join(tmpdir(), "grid-stale-scratch-"));
	const agent = join(directory, "agent"); mkdirSync(agent, { mode: 0o700 });
	createNativeWorkbench("grid-owner", join(directory, "registry"));
	Object.assign(process.env, { PI_GRID_STUB_STATE: join(directory, "state.json"), PI_CODING_AGENT_DIR: agent, PI_NATIVE_WORKBENCH_DIR: join(directory, "registry"), HERDR_BIN_PATH: stub, HERDR_PANE_ID: "main", HERDR_TAB_ID: "tab", HERDR_WORKSPACE_ID: "workspace", HERDR_SOCKET_PATH: join(directory, "herdr.sock") });
	const writeStaleJournal = () => {
		const key = createHash("sha256").update(JSON.stringify([process.env.HERDR_SOCKET_PATH, "tab"])).digest("hex");
		writeFileSync(join(directory, "registry", `grid-${key}.json`), JSON.stringify({ tab_id: "scratch-stale", pane_id: "scratch-root-stale", terminal_id: "term-scratch-root-stale", children: [] }));
	};
	save({ area: { x: 0, y: 0, width: 133, height: 35 }, counter: 0, scratch: 0, calls: [], panes: { main: { pane_id: "main", terminal_id: "main-terminal", tab_id: "tab", workspace_id: "workspace" } }, trees: { tab: { type: "pane", pane_id: "main" } } });
	const server = createServer(socket => {
		let buffer = "";
		socket.on("data", data => {
			buffer += data;
			if (!buffer.includes("\n")) return;
			const request = JSON.parse(buffer.split("\n")[0]);
			try { socket.end(JSON.stringify({ id: request.id, result: rpc(request.method, request.params) }) + "\n"); }
			catch (error) { socket.end(JSON.stringify({ id: request.id, error: { message: String(error) } }) + "\n"); }
		});
	});
	await new Promise<void>(resolve => server.listen(process.env.HERDR_SOCKET_PATH, resolve));
	try {
		// One child in a valid right split at the half-width ratio.
		await allocateOwned({ instanceId: "grid-instance-001" }, directory);
		// Simulate an interrupted rebuild: a stale journal referencing a scratch tab/root that
		// no longer exists (e.g. the user closed the visible pi-layout-scratch tab, or the
		// tab-close response was lost after the server already closed it).
		writeStaleJournal();
		// The next allocation must discard the stale journal and create a fresh scratch instead
		// of failing closed with "Native scratch identity changed."
		await allocateOwned({ instanceId: "grid-instance-002" }, directory);
		const state = load();
		assert.equal(readFileSync(join(directory, "registry", "instances", "grid-instance-002.json"), "utf8").includes("allocated"), true);
		// No stale scratch tab remains; only the main tab is live.
		assert.deepEqual(Object.keys(state.trees).filter(name => name !== "tab"), []);
		assert.deepEqual(load().panes[Object.keys(load().panes).find(p => p.startsWith("scratch")) as string], undefined);
	} finally {
		await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
	}
});

test("close waits for the shared lock and closes a child parked in the scratch tab", async () => {
	const saved = { ...process.env };
	const directory = mkdtempSync(join(tmpdir(), "grid-close-scratch-"));
	const agent = join(directory, "agent"); mkdirSync(agent, { mode: 0o700 });
	createNativeWorkbench("grid-owner", join(directory, "registry"));
	Object.assign(process.env, { PI_GRID_STUB_STATE: join(directory, "state.json"), PI_CODING_AGENT_DIR: agent, PI_NATIVE_WORKBENCH_DIR: join(directory, "registry"), HERDR_BIN_PATH: stub, HERDR_PANE_ID: "main", HERDR_TAB_ID: "tab", HERDR_WORKSPACE_ID: "workspace", HERDR_SOCKET_PATH: join(directory, "herdr.sock") });
	// The record keeps the original tab while a concurrent reflow parks the live pane in scratch.
	const recorded = { pane_id: "child-1", terminal_id: "terminal-1", tab_id: "tab", workspace_id: "workspace" };
	const live = { ...recorded, tab_id: "scratch-1", tokens: { "native-child": "grid-instance-001" } };
	const scratchRoot = { pane_id: "scratch-root-1", terminal_id: "terminal-scratch-root-1", tab_id: "scratch-1", workspace_id: "workspace" };
	save({ area: { x: 0, y: 0, width: 133, height: 35 }, counter: 1, scratch: 1, calls: [], panes: { main: { pane_id: "main", terminal_id: "main-terminal", tab_id: "tab", workspace_id: "workspace" }, [live.pane_id]: live, [scratchRoot.pane_id]: scratchRoot }, trees: { tab: { type: "pane", pane_id: "main" }, "scratch-1": { type: "split", direction: "right", ratio: 0.5, first: { type: "pane", pane_id: scratchRoot.pane_id }, second: { type: "pane", pane_id: live.pane_id } } } });
	const key = createHash("sha256").update(JSON.stringify([process.env.HERDR_SOCKET_PATH, "tab"])).digest("hex");
	writeFileSync(join(directory, "registry", `grid-${key}.json`), JSON.stringify({ tab_id: "scratch-1", pane_id: scratchRoot.pane_id, terminal_id: scratchRoot.terminal_id, children: [live.pane_id] }));
	const server = createServer(socket => {
		let buffer = "";
		socket.on("data", data => {
			buffer += data;
			if (!buffer.includes("\n")) return;
			const request = JSON.parse(buffer.split("\n")[0]);
			try { socket.end(JSON.stringify({ id: request.id, result: rpc(request.method, request.params) }) + "\n"); }
			catch (error) { socket.end(JSON.stringify({ id: request.id, error: { message: String(error) } }) + "\n"); }
		});
	});
	await new Promise<void>(resolve => server.listen(process.env.HERDR_SOCKET_PATH, resolve));
	try {
		await closeOwned({ invocation: { instanceId: "grid-instance-001" }, pane: recorded, shellPid: 99999999, state: "ready" });
		const state = load();
		assert.equal(state.panes[live.pane_id], undefined);
		assert.deepEqual(Object.keys(state.trees), ["tab"]);
		assert.deepEqual(snapshot(state).panes, [{ pane_id: "main", rect: { x: 0, y: 0, width: 133, height: 35 } }]);
	} finally {
		await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
	}
});

async function backendFixture() {
	const saved = { ...process.env };
	const directory = mkdtempSync(join(tmpdir(), "grid-backend-"));
	const agent = join(directory, "agent"); mkdirSync(agent, { mode: 0o700 });
	writeFileSync(join(agent, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "literal-fixture-not-a-credential" } }));
	createNativeWorkbench("grid-owner", join(directory, "registry"));
	Object.assign(process.env, { PI_GRID_STUB_STATE: join(directory, "state.json"), PI_CODING_AGENT_DIR: agent, PI_NATIVE_WORKBENCH_DIR: join(directory, "registry"), HERDR_BIN_PATH: stub, HERDR_PANE_ID: "main", HERDR_TAB_ID: "tab", HERDR_WORKSPACE_ID: "workspace", HERDR_SOCKET_PATH: join(directory, "herdr.sock") });
	save({ area: { x: 0, y: 0, width: 160, height: 35 }, counter: 0, scratch: 0, calls: [], panes: { main: { pane_id: "main", terminal_id: "main-terminal", tab_id: "tab", workspace_id: "workspace" }, foreign: { pane_id: "foreign", terminal_id: "foreign-terminal", tab_id: "tab", workspace_id: "workspace" } }, trees: { tab: { type: "split", direction: "right", ratio: 0.6, first: { type: "pane", pane_id: "main" }, second: { type: "pane", pane_id: "foreign" } } } });
	const server = createServer(socket => {
		let buffer = "";
		socket.on("data", data => {
			buffer += data;
			if (!buffer.includes("\n")) return;
			const request = JSON.parse(buffer.split("\n")[0]);
			try { socket.end(JSON.stringify({ id: request.id, result: rpc(request.method, request.params) }) + "\n"); }
			catch (error) { socket.end(JSON.stringify({ id: request.id, error: { message: String(error) } }) + "\n"); }
		});
	});
	await new Promise<void>(resolve => server.listen(process.env.HERDR_SOCKET_PATH, resolve));
	const { peerPaths } = await import("../native-host/peer-paths.mjs");
	process.env.JITI_ALIAS = JSON.stringify(peerPaths);
	process.env.PI_ASYNC_NATIVE_RUNNER = "1";
	await import("../runner-peer-preload.mjs");
	const sdk = await import(pathToFileURL(peerPaths["@earendil-works/pi-coding-agent"]).href);
	const { buildInProcessChildLaunch, createReportedChildSessionInput } = await import("../src/runs/shared/child-launch.ts");
	const { default: nativeBackend } = await import("../native-host/backend.ts");
	const registry = new sdk.ModelRegistry(await sdk.ModelRuntime.create());
	const input = (id: string) => {
		const built = buildInProcessChildLaunch({ cwd: directory, host: "parent", sessionEnabled: false, model: "openai/gpt-5.5", childAgentName: "reviewer", childIndex: 0, runId: "grid-run", parentSessionId: "grid-owner", tools: ["read"], inheritProjectContext: false, inheritGlobalContext: false, inheritSkills: false, systemPrompt: "literal policy", systemPromptMode: "replace", maxSubagentDepth: 2 });
		const launch = createReportedChildSessionInput(built, { writeStderrLine() {} });
		launch.parentProviderRegistry = registry;
		return { invocation: { instanceId: id, parentSessionId: "grid-owner", runId: "grid-run", childIndex: 0, agent: "reviewer" }, launch };
	};
	const row = (id: string) => JSON.parse(readFileSync(join(directory, "registry", "instances", `${id}.json`), "utf8"));
	return { directory, input, row, backend: nativeBackend(), async close() {
		await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
		rmSync(directory, { recursive: true, force: true });
	} };
}

const waitUntil = async (predicate: () => boolean) => {
	const deadline = Date.now() + 60000;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error("test condition timed out");
		await new Promise(resolve => setTimeout(resolve, 10));
	}
};

test("expired backend admission closes its allocated pane without late pane run", { timeout: 90000 }, async (t) => {
	const fixture = await backendFixture();
	const id = "grid-timeout-105";
	const input = fixture.input(id);
	let release!: () => void;
	let locked!: () => void;
	const acquired = new Promise<void>(resolve => locked = resolve);
	const gate = new Promise<void>(resolve => release = resolve);
	const lock = withHerdrPaneAllocationLock(JSON.stringify(["native-grid", process.env.HERDR_SOCKET_PATH, "workspace", "tab"]), async () => { locked(); await gate; });
	const originalTimer = globalThis.setTimeout;
	let fire: (() => void) | undefined;
	try {
		await fixture.backend.preflight(input);
		await acquired;
		t.mock.method(globalThis, "setTimeout", ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
			if (delay === 30000) fire = () => callback(...args);
			return originalTimer(callback, delay, ...args);
		}) as typeof setTimeout);
		const before = load();
		const foreignPane = before.panes.foreign;
		const foreignGeometry = snapshot(before).panes.find(p => p.pane_id === "foreign");
		const creating = fixture.backend.create(input).then(() => undefined, error => error);
		await waitUntil(() => !!fire);
		fire!();
		release();
		await lock;
		const failure = await creating;
		const after = load();
		assert.deepEqual(after.calls.filter(call => call[0] === "pane" && call[1] === "run"), [], "no pane run after admission timeout");
		assert.equal(failure?.message, "Local child host admission timed out.");
		assert.deepEqual(after.calls.filter(call => call[0] === "pane" && call[1] === "close").map(call => call[2]), ["child-1"]);
		assert.equal(fixture.row(id).state, "closed");
		assert.equal(fixture.row(id).identity.pane.pane_id, "child-1");
		assert.deepEqual(after.panes.foreign, foreignPane);
		assert.deepEqual(snapshot(after).panes.find(p => p.pane_id === "foreign"), foreignGeometry);
	} finally { release?.(); await lock; t.mock.restoreAll(); await fixture.close(); }
});

test("timeout stops the identified host and closes its owned pane", { timeout: 90000 }, async (t) => {
	const fixture = await backendFixture();
	const id = "grid-running-host-105";
	const originalTimer = globalThis.setTimeout;
	let fire: (() => void) | undefined;
	let relay: ReturnType<typeof spawn> | undefined;
	let exited: Promise<number | null> | undefined;
	let hostPid: number | undefined;
	let descriptor: string | undefined;
	try {
		const input = fixture.input(id);
		await fixture.backend.preflight(input);
		t.mock.method(globalThis, "setTimeout", ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
			if (delay === 30000) fire = () => callback(...args);
			return originalTimer(callback, delay, ...args);
		}) as typeof setTimeout);
		const creating = fixture.backend.create(input).then(() => undefined, error => error);
		await waitUntil(() => !!fire && load().calls.some(call => call[0] === "pane" && call[1] === "run"));
		const run = load().calls.find(call => call[0] === "pane" && call[1] === "run");
		descriptor = run.at(-1).match(/'([^']*pi-local-child-[^']*\/owner\.json)'/)?.[1];
		assert.ok(descriptor);
		const identity = join(fixture.directory, "host-identity.json");
		const entry = fileURLToPath(new URL("../native-host/entry.mjs", import.meta.url));
		const hold = fileURLToPath(new URL("./support/descriptor-host-pause.mjs", import.meta.url));
		relay = spawn("python3", [fileURLToPath(new URL("./support/actual-host-pty.py", import.meta.url)), identity, join(fixture.directory, "host-output"), process.execPath, hold, entry, descriptor], { stdio: ["pipe", "ignore", "pipe"] });
		exited = new Promise((resolve, reject) => { relay!.once("error", reject); relay!.once("exit", resolve); });
		await waitUntil(() => existsSync(identity));
		hostPid = JSON.parse(readFileSync(identity, "utf8")).hostPid;
		const argv = readFileSync(`/proc/${hostPid}/cmdline`, "utf8").split("\0");
		assert.ok(argv.includes(entry) && argv.includes(descriptor));
		const state = load(); state.foreground = [{ pid: hostPid, argv }]; save(state);
		fire!();
		const failure = await creating;
		assert.equal(failure?.message, "Local child host admission timed out.");
		await exited;
		assert.throws(() => process.kill(hostPid!, 0), { code: "ESRCH" });
		assert.equal(fixture.row(id).state, "closed");
		assert.equal(load().panes["child-1"], undefined);
	} finally {
		fire?.();
		if (hostPid && existsSync(`/proc/${hostPid}/cmdline`)) {
			const argv = readFileSync(`/proc/${hostPid}/cmdline`, "utf8").split("\0");
			if (descriptor && argv.includes(descriptor)) process.kill(hostPid, "SIGKILL");
		}
		if (relay && relay.exitCode === null && relay.signalCode === null) relay.kill("SIGTERM");
		if (exited) await exited;
		t.mock.restoreAll();
		await fixture.close();
	}
});

test("a failed pane run response retains the pane and both startup and cleanup failures", { timeout: 90000 }, async () => {
	const fixture = await backendFixture();
	const id = "grid-run-uncertain-105";
	try {
		const input = fixture.input(id);
		await fixture.backend.preflight(input);
		const state = load(); state.failRunResponse = true; save(state);
		const failure = await fixture.backend.create(input).then(() => undefined, error => error);
		const after = load();
		assert.equal(after.calls.filter(call => call[0] === "pane" && call[1] === "run").length, 1);
		assert.equal(after.calls.filter(call => call[0] === "pane" && call[1] === "close").length, 0);
		assert.equal(after.panes["child-1"].terminal_id, "terminal-1");
		assert.equal(fixture.row(id).state, "allocated");
		assert.ok(failure instanceof AggregateError);
		assert.match(failure.message, /grid-run-uncertain-105.*injected run response failure/u);
		assert.match(failure.cause.message, /injected run response failure/u);
		assert.strictEqual(failure.errors[0], failure.cause);
		assert.match(failure.errors[1].message, /uncertain|unproved/u);
	} finally { await fixture.close(); }
});

test("close rechecks ownership under the grid lock after an idle proof", { timeout: 90000 }, async (t) => {
	const fixture = await backendFixture();
	let release!: () => void;
	let locked!: () => void;
	const acquired = new Promise<void>(resolve => locked = resolve);
	const gate = new Promise<void>(resolve => release = resolve);
	let lock: Promise<void> | undefined;
	try {
		const record = await allocateOwned({ instanceId: "grid-drift-105" }, fixture.directory);
		lock = withHerdrPaneAllocationLock(JSON.stringify(["native-grid", process.env.HERDR_SOCKET_PATH, "workspace", "tab"]), async () => { locked(); await gate; });
		await acquired;
		const callsBefore = load().calls.length;
		const originalKill = process.kill;
		const signals: unknown[] = [];
		t.mock.method(process, "kill", ((pid, signal) => { if (signal !== 0) signals.push([pid, signal]); return originalKill(pid, signal); }) as typeof process.kill);
		const closing = closeOwned(record).then(() => undefined, error => error);
		await waitUntil(() => load().calls.slice(callsBefore).some(call => call[0] === "pane" && call[1] === "process-info"));
		const state = load(); state.panes[record.pane.pane_id].tokens["native-child"] = "foreign-token"; save(state);
		release(); await lock;
		const failure = await closing;
		assert.match(failure?.message, /ownership drift/u);
		assert.deepEqual(signals, []);
		assert.equal(load().calls.slice(callsBefore).filter(call => call[0] === "pane" && call[1] === "close").length, 0);
		assert.equal(load().panes[record.pane.pane_id].tokens["native-child"], "foreign-token");
		assert.equal(fixture.row("grid-drift-105").state, "allocated");
	} finally { release?.(); await lock; t.mock.restoreAll(); await fixture.close(); }
});

test("admission expiring during the idle wait blocks the final dispatch", { timeout: 90000 }, async (t) => {
	const fixture = await backendFixture();
	const id = "grid-idle-timeout-105";
	const originalTimer = globalThis.setTimeout;
	let fire: (() => void) | undefined;
	try {
		const input = fixture.input(id);
		await fixture.backend.preflight(input);
		const state = load(); state.busy = "child-1"; save(state);
		t.mock.method(globalThis, "setTimeout", ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
			if (delay === 30000) fire = () => callback(...args);
			return originalTimer(callback, delay, ...args);
		}) as typeof setTimeout);
		const creating = fixture.backend.create(input).then(() => undefined, error => error);
		await waitUntil(() => !!fire && load().calls.filter(call => call[0] === "pane" && call[1] === "process-info" && call.includes("child-1")).length >= 2);
		fire!();
		const idle = load(); delete idle.busy; save(idle);
		const failure = await creating;
		const after = load();
		assert.equal(failure?.message, "Local child host admission timed out.");
		assert.deepEqual(after.calls.filter(call => call[0] === "pane" && call[1] === "run"), []);
		assert.deepEqual(after.calls.filter(call => call[0] === "pane" && call[1] === "close").map(call => call[2]), ["child-1"]);
		assert.equal(fixture.row(id).state, "closed");
	} finally { t.mock.restoreAll(); await fixture.close(); }
});
