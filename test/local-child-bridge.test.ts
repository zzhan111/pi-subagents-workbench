import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createLocalChildBridgeOwner, serveLocalChildSession } from "../src/runs/shared/local-child-bridge.ts";
import { encodeHerdrPiFrame, HerdrPiFrameDecoder, HERDR_PI_MAX_FRAME_BYTES } from "../src/runs/shared/herdr-pi-protocol.ts";

function proof(value: Record<string, unknown>) {
	if (process.env.PI_LOCAL_CHILD_BRIDGE_PROOF_LOG) appendFileSync(process.env.PI_LOCAL_CHILD_BRIDGE_PROOF_LOG, JSON.stringify(value) + "\n");
}
const modelId = "openai-codex/gpt-6.1-sol";
const invocation = () => ({ instanceId: randomUUID(), parentSessionId: "literal-root", runId: "literal-run", childIndex: 0, agent: "poteto-agent" });
async function launch(t: TestContext, mode = "", prove = true) {
	const dir = mkdtempSync(join(tmpdir(), "local-bridge-test-"));
	const logPath = join(dir, "events.jsonl");
	let pid: number | undefined;
	let exited!: Promise<number | null>;
	const captures: unknown[] = [];
	const owner = await createLocalChildBridgeOwner(invocation(), {
		modelId, admissionTimeoutMs: 3000,
		receiveCapture: (record) => { captures.push(record); },
		async proveHostExit(observed) {
			assert.equal(observed, pid, "proof must refer to the process launched for this instance");
			if (!prove) throw new Error("literal unproved host exit");
			assert.equal(await exited, 0);
			assert.throws(() => process.kill(observed, 0), { code: "ESRCH" });
			proof({ event: "process-exit-proved", pid: observed, exitCode: 0 });
		},
	});
	const host = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./support/local-child-bridge-host.mjs", import.meta.url)), owner.descriptorPath, logPath, mode], { stdio: ["ignore", "pipe", "pipe"] });
	pid = host.pid;
	const identity = JSON.parse(readFileSync(owner.descriptorPath, "utf8")).invocation;
	proof({ event: "host-started", pid, ownerPid: process.pid, identity, descriptorPath: owner.descriptorPath, mode });
	const creating = new Promise<void>((resolve) => host.stdout.once("data", () => resolve()));
	let stderr = "";
	host.stderr.on("data", (chunk) => { stderr += chunk; });
	exited = new Promise((resolve, reject) => { host.once("exit", resolve); host.once("error", reject); });
	t.after(async () => {
		await owner.close();
		if (host.exitCode === null && host.signalCode === null) host.kill("SIGKILL");
		await exited;
		assert.throws(() => process.kill(host.pid!, 0), { code: "ESRCH" });
		proof({ event: "test-cleanup-proved", pid, instanceId: identity.instanceId, exitCode: host.exitCode, signal: host.signalCode, descriptorRemoved: !existsSync(owner.descriptorPath) });
		rmSync(dir, { recursive: true, force: true });
		assert.equal(stderr, "");
	});
	return { owner, host, exited, creating, captures, log: () => readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line)) };
}

test("coalesced valid frames respect per-frame limits, not socket chunk size", () => {
	const first = encodeHerdrPiFrame({ protocol: 1, runId: "literal-run", type: "event", text: "x".repeat(600000) });
	const second = encodeHerdrPiFrame({ protocol: 1, runId: "literal-run", type: "reply", text: "y".repeat(600000) });
	const frames = new HerdrPiFrameDecoder().push(Buffer.concat([first, second]));
	assert.deepEqual(frames.map((frame) => [frame.type, (frame.text as string).length]), [["event", 600000], ["reply", 600000]]);
	assert.throws(() => new HerdrPiFrameDecoder().push(Buffer.from("x".repeat(HERDR_PI_MAX_FRAME_BYTES))), /frame exceeds/);
	assert.throws(() => new HerdrPiFrameDecoder().push(Buffer.from("x".repeat(HERDR_PI_MAX_FRAME_BYTES) + "\n")), /frame exceeds/);
	const decoder = new HerdrPiFrameDecoder();
	assert.deepEqual(decoder.push(first.subarray(0, 17)), []);
	assert.equal(decoder.push(first.subarray(17))[0].type, "event");
	decoder.end();
});

test("a real separate process owns prompt results, controls and acknowledged cleanup", { timeout: 10000 }, async (t) => {
	const { owner, host, log } = await launch(t);
	const child = await owner.session;
	assert.throws(() => owner.assertCanLaunch(), /already admitted/u);
	const events: unknown[] = [];
	child.subscribe((event) => events.push(event));
	await child.prompt("literal task");
	await child.steer("literal steering");
	await child.followUp("literal followup");
	assert.deepEqual(child.messages, [
		{ role: "assistant", content: [{ type: "text", text: "HOST:literal task" }] },
		{ role: "user", content: "STEER:literal steering" },
		{ role: "user", content: "FOLLOW:literal followup" },
	]);
	assert.deepEqual(events, [{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "HOST:literal task" }] } }]);
	assert.equal(child.hasQueuedMessages!(), true);
	await assert.rejects(child.prompt("fail"), /literal prompt failure/);
	await child.abort();
	assert.equal(child.hasQueuedMessages!(), false);
	const disposing = child.dispose();
	assert.equal(child.dispose(), disposing);
	await disposing;
	assert.equal(child.modelId, "openai-codex/gpt-6.1-sol");
	assert.notEqual(host.pid, process.pid);
	assert.equal(existsSync(owner.descriptorPath), false);
	assert.deepEqual(log().slice(1), ["aborted", "aborted", "disposed", "host-terminal"]);
});

test("large UTF-8 transcripts and events use bounded frames and subsequent snapshots send only deltas", { timeout: 10000 }, async (t) => {
	const { owner, log } = await launch(t, "large-transcript");
	const child = await owner.session;
	const events: unknown[] = [];
	child.subscribe((event) => events.push(event));
	const message = { role: "assistant", content: [{ type: "text", text: '🧪\\"\n'.repeat(200000) }] };
	await child.prompt("large");
	assert.deepEqual(child.messages, [message]);
	assert.deepEqual(events, [{ type: "message_end", message }]);
	await child.steer("small addition");
	assert.deepEqual(child.messages, [message, { role: "user", content: "STEER:small addition" }]);
	const additions = log().filter((entry) => entry.delta?.messages?.length);
	assert.deepEqual(additions.map((entry) => entry.delta), [
		{ start: 1, messages: [{ role: "user", content: "STEER:small addition" }], length: 2 },
	]);
	await child.prompt("mutate");
	assert.deepEqual(child.messages, [{ role: "assistant", content: "mutated" }, { role: "user", content: "STEER:small addition" }]);
	await child.prompt("replace");
	assert.deepEqual(child.messages, [{ role: "user", content: "replacement" }]);
	await child.prompt("truncate");
	assert.deepEqual(child.messages, []);
	await child.dispose();
	const physical = log().filter((entry) => entry.wire);
	assert.ok(physical.filter((entry) => entry.wire === "fragment").length > 2);
	assert.ok(physical.every((entry) => entry.bytes <= HERDR_PI_MAX_FRAME_BYTES));
	assert.ok(physical.some((entry) => entry.wire === "reply" && entry.delta?.start === 1 && entry.delta?.messages.length === 0));
});

test("coalesced replies and keyboard events apply transcript deltas in wire order", { timeout: 5000 }, async () => {
	const identity = invocation();
	const owner = await createLocalChildBridgeOwner(identity, { modelId, proveHostExit: async () => {}, admissionTimeoutMs: 1000 });
	const descriptor = JSON.parse(readFileSync(owner.descriptorPath, "utf8"));
	const socket = createConnection(descriptor.socketPath);
	socket.on("error", () => {});
	const decoder = new HerdrPiFrameDecoder();
	const frame = (type: string, fields: Record<string, unknown> = {}) => encodeHerdrPiFrame({ protocol: 1, runId: identity.instanceId, type, ...fields });
	const snapshot = (start: number, messages: unknown[], length: number) => ({ sessionId: "literal-ordered-session", modelId, queued: false, transcript: { start, messages, length } });
	socket.on("connect", () => socket.write(frame("hello", { token: descriptor.token, invocation: identity, pid: process.pid, operations: ["prompt", "steer", "followUp", "abort", "dispose", "settle"], transport: "delta-fragments-v1" })));
	socket.on("data", (chunk) => {
		for (const received of decoder.push(chunk)) {
			if (received.type === "admitted") socket.write(frame("ready", { snapshot: snapshot(0, [], 0) }));
			if (received.type === "request") {
				assert.equal(received.operation, "prompt");
				if (received.text === "malformed") {
					socket.write(frame("fragment", { offset: 1, data: "{", final: true }));
					continue;
				}
				socket.write(Buffer.concat([
					frame("reply", { requestId: received.requestId, snapshot: snapshot(0, [{ role: "user", content: "owner" }], 1) }),
					frame("event", { event: { type: "keyboard" }, snapshot: snapshot(1, [{ role: "user", content: "keyboard" }], 2) }),
				]));
			}
		}
	});
	try {
		const child = await owner.session;
		const seen: unknown[] = [];
		child.subscribe(() => seen.push([...child.messages]));
		await child.prompt("owner command");
		const expected = [{ role: "user", content: "owner" }, { role: "user", content: "keyboard" }];
		assert.deepEqual(seen, [expected]);
		assert.deepEqual(child.messages, expected);
		await assert.rejects(child.prompt("malformed"), /Invalid local child fragment/);
		assert.deepEqual(child.messages, expected);
	} finally { socket.destroy(); await owner.close(); }
});

test("abort crosses transport while a prompt is still pending", { timeout: 10000 }, async (t) => {
	const { owner } = await launch(t);
	const child = await owner.session;
	let resolveWaiting!: () => void;
	const waiting = new Promise<void>((resolve) => { resolveWaiting = resolve; });
	child.subscribe((event) => { if (event.type === "waiting") resolveWaiting(); });
	const prompt = child.prompt("wait");
	await waiting;
	await child.abort();
	await prompt;
	await child.prompt("after abort");
	assert.deepEqual(child.messages, [{ role: "assistant", content: [{ type: "text", text: "HOST:after abort" }] }]);
	await child.dispose();
});

test("concurrent same-name instances never share native process or session", { timeout: 10000 }, async (t) => {
	const [one, two] = await Promise.all([launch(t), launch(t)]);
	const [left, right] = await Promise.all([one.owner.session, two.owner.session]);
	await Promise.all([left.prompt("left"), right.prompt("right")]);
	assert.deepEqual(left.messages, [{ role: "assistant", content: [{ type: "text", text: "HOST:left" }] }]);
	assert.deepEqual(right.messages, [{ role: "assistant", content: [{ type: "text", text: "HOST:right" }] }]);
	assert.notEqual(left.sessionId, right.sessionId);
	assert.notEqual(one.host.pid, two.host.pid);
	await Promise.all([left.dispose(), right.dispose()]);
});

test("exit acknowledgement alone cannot satisfy process cleanup proof", { timeout: 10000 }, async (t) => {
	const { owner } = await launch(t, "", false);
	const child = await owner.session;
	await assert.rejects(child.dispose(), /literal unproved host exit/);
	assert.equal(existsSync(owner.descriptorPath), true, "retain ownership evidence when process proof fails");
});

test("host cleanup failure cannot become successful disposal", { timeout: 10000 }, async (t) => {
	const { owner } = await launch(t, "fail-dispose");
	const child = await owner.session;
	await assert.rejects(child.dispose(), /literal cleanup failure/);
	assert.equal(existsSync(owner.descriptorPath), true);
});

test("startup failure and host loss are explicit errors", { timeout: 10000 }, async (t) => {
	const failing = await launch(t, "fail-create");
	await assert.rejects(failing.owner.session, /literal startup failure/);
	const running = await launch(t);
	const child = await running.owner.session;
	running.host.kill("SIGKILL");
	await running.exited;
	await assert.rejects(child.prompt("cannot execute"), /transport closed/);
});

test("owner loss during creation still disposes the eventually created session", { timeout: 10000 }, async (t) => {
	const { owner, exited, creating, log } = await launch(t, "slow-create");
	await creating;
	await owner.close();
	await assert.rejects(owner.session, /cancelled|closed/);
	assert.equal(await exited, 1);
	assert.deepEqual(log().slice(1, 3), ["aborted", "disposed"]);
});

test("unknown host credentials are rejected and admission remains available", { timeout: 10000 }, async (t) => {
	const { owner } = await launch(t);
	const descriptor = JSON.parse(readFileSync(owner.descriptorPath, "utf8"));
	const socket = createConnection(descriptor.socketPath);
	socket.on("error", () => {});
	await new Promise<void>((resolve) => socket.once("connect", resolve));
	socket.write(encodeHerdrPiFrame({ protocol: 1, runId: descriptor.invocation.instanceId, type: "hello", token: "wrong", pid: process.pid, invocation: descriptor.invocation, operations: ["prompt", "steer", "followUp", "abort", "dispose", "settle"] }));
	await new Promise<void>((resolve) => socket.once("close", resolve));
	const child = await owner.session;
	await child.prompt("authenticated");
	assert.deepEqual(child.messages, [{ role: "assistant", content: [{ type: "text", text: "HOST:authenticated" }] }]);
	await child.dispose();
});

test("disposal aborts and drains an active prompt before host exit", { timeout: 10000 }, async (t) => {
	const { owner, log } = await launch(t);
	const child = await owner.session;
	let notify!: () => void;
	const waiting = new Promise<void>((resolve) => { notify = resolve; });
	child.subscribe((event) => { if (event.type === "waiting") notify(); });
	const prompt = child.prompt("wait");
	await waiting;
	await child.dispose();
	await prompt;
	assert.deepEqual(log().slice(1), ["aborted", "disposed", "host-terminal"]);
	await assert.rejects(child.prompt("late"), /shutting down/);
});

test("admission timeout allocates no child and removes its private endpoint", { timeout: 10000 }, async () => {
	const owner = await createLocalChildBridgeOwner(invocation(), {
		modelId, admissionTimeoutMs: 10,
		async proveHostExit() { throw new Error("No host may be admitted"); },
	});
	await assert.rejects(owner.session, /admission timed out/);
	await owner.close();
	assert.equal(existsSync(owner.descriptorPath), false);
});

test("failed abort still attempts session disposal without inventing shutdown success", { timeout: 10000 }, async (t) => {
	const { owner, log } = await launch(t, "fail-abort");
	const child = await owner.session;
	await assert.rejects(child.dispose(), /literal abort failure/);
	assert.deepEqual(log().slice(1), ["disposed"]);
	assert.equal(existsSync(owner.descriptorPath), true);
});

test("settlement drains accepted commands, closes admission, and acknowledges owner captures", { timeout: 10000 }, async (t) => {
	const { owner, captures, log } = await launch(t, "captures");
	const child = await owner.session;
	assert.deepEqual(captures, [{ kind: "startup", value: 1 }]);
	let waiting!: () => void;
	const started = new Promise<void>((resolve) => { waiting = resolve; });
	child.subscribe((event) => { if (event.type === "waiting") waiting(); });
	const prompt = child.prompt("wait");
	await started;
	let settled = false;
	const settling = child.settle!().then(() => { settled = true; });
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal(settled, false);
	assert.ok(log().includes("settling"));
	await assert.rejects(child.steer("too late"), /admission is closed/u);
	await child.abort();
	await prompt;
	await settling;
	assert.deepEqual(captures, [{ kind: "startup", value: 1 }, { kind: "prompt", value: "wait" }]);
	await child.dispose();
	assert.deepEqual(captures.at(-1), { kind: "shutdown", value: 3 });
});

async function runEntry(descriptorPath: string, directory: string, extraEnv: Record<string, string> = {}) {
	const identity = join(directory, "pty-identity.json");
	const transcript = join(directory, "pty-output.txt");
	const sentinel = join(directory, "materializer-invoked");
	const child = spawn("python3", [
		fileURLToPath(new URL("./support/actual-host-pty.py", import.meta.url)), identity, transcript,
		process.execPath, "--experimental-strip-types", fileURLToPath(new URL("../native-host/entry.mjs", import.meta.url)),
		descriptorPath, fileURLToPath(new URL("./support/descriptor-sentinel-materializer.mjs", import.meta.url)),
	], { env: { ...process.env, PI_OFFLINE: "1", TERM: "xterm-256color", DESCRIPTOR_SENTINEL: sentinel, ...extraEnv }, stdio: ["pipe", "pipe", "pipe"] });
	let stderr = "";
	child.stderr.on("data", (chunk) => stderr += chunk);
	const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", (code, signal) => resolve({ code, signal }));
	});
	return { ...result, transcript: readFileSync(transcript, "utf8"), stderr, sentinel: existsSync(sentinel), identity: JSON.parse(readFileSync(identity, "utf8")) };
}

for (const cause of ["close", "timeout"] as const) {
	test(`real PTY host reports unavailable descriptor after owner ${cause}`, { timeout: 45000 }, async () => {
		const directory = mkdtempSync(join(tmpdir(), "descriptor-pty-"));
		const owner = await createLocalChildBridgeOwner(invocation(), { modelId, admissionTimeoutMs: cause === "timeout" ? 10 : 3000, proveHostExit: async () => {} });
		try {
			if (cause === "close") await owner.close();
			await assert.rejects(owner.session, { message: cause === "close" ? "Local child admission cancelled." : "Local child host admission timed out." });
			await owner.close();
			assert.equal(existsSync(owner.descriptorPath), false);
			const host = await runEntry(owner.descriptorPath, directory);
			assert.equal(host.code, 1);
			assert.equal(host.signal, null);
			assert.match(host.transcript, /Local child owner descriptor unavailable\./u);
			assert.doesNotMatch(host.transcript, /lstat|node:internal\/fs|\bENOENT\b/u);
			assert.equal(host.sentinel, false);
			assert.equal(host.stderr, "");
			assert.ok(host.identity.hostPid > 0);
		} finally { await owner.close(); rmSync(directory, { recursive: true, force: true }); }
	});
}

test("real PTY host reports owner loss after descriptor read", { timeout: 60000 }, async () => {
	const directory = mkdtempSync(join(tmpdir(), "descriptor-read-pty-"));
	const owner = await createLocalChildBridgeOwner(invocation(), { modelId, admissionTimeoutMs: 30000, proveHostExit: async () => {} });
	const read = join(directory, "read"), release = join(directory, "release");
	const hook = fileURLToPath(new URL("./support/descriptor-read-pause.mjs", import.meta.url));
	const running = runEntry(owner.descriptorPath, directory, {
		NODE_OPTIONS: `--import=${pathToFileURL(hook).href}`, PI_TEST_DESCRIPTOR: owner.descriptorPath,
		PI_TEST_DESCRIPTOR_READ: read, PI_TEST_DESCRIPTOR_RELEASE: release,
	});
	try {
		const deadline = Date.now() + 30000;
		while (!existsSync(read)) {
			if (Date.now() >= deadline) throw new Error("Host did not read its descriptor.");
			await new Promise(resolve => setTimeout(resolve, 10));
		}
		await owner.close();
		await assert.rejects(owner.session, /admission cancelled/u);
		writeFileSync(release, "release");
		const host = await running;
		assert.equal(host.code, 1);
		assert.equal(host.signal, null);
		assert.match(host.transcript, /Local child owner connection unavailable\./u);
		assert.doesNotMatch(host.transcript, /\bENOENT\b|triggerUncaughtException/u);
		assert.equal(host.sentinel, false);
	} finally {
		if (!existsSync(release)) writeFileSync(release, "release");
		await owner.close();
		await running;
		rmSync(directory, { recursive: true, force: true });
	}
});

test("descriptor checks preserve unsafe, malformed, permission and path errors", { timeout: 90000 }, async () => {
	const directory = mkdtempSync(join(tmpdir(), "descriptor-security-"));
	const descriptor = join(directory, "descriptor.json");
	const link = join(directory, "link.json");
	const inaccessible = join(directory, "private");
	try {
		writeFileSync(descriptor, "{}", { mode: 0o600 });
		symlinkSync(descriptor, link);
		let host = await runEntry(link, directory);
		assert.equal(host.code, 1);
		assert.match(host.transcript, /Unsafe local child descriptor\./u);
		assert.doesNotMatch(host.transcript, /owner descriptor unavailable/u);
		chmodSync(descriptor, 0o644);
		host = await runEntry(descriptor, directory);
		assert.match(host.transcript, /Unsafe local child descriptor\./u);
		assert.doesNotMatch(host.transcript, /owner descriptor unavailable/u);
		chmodSync(descriptor, 0o600);
		writeFileSync(descriptor, "{");
		host = await runEntry(descriptor, directory);
		assert.match(host.transcript, /SyntaxError/u);
		assert.doesNotMatch(host.transcript, /owner descriptor unavailable/u);
		host = await runEntry(join(descriptor, "child"), directory);
		assert.match(host.transcript, /ENOTDIR/u);
		assert.doesNotMatch(host.transcript, /owner descriptor unavailable/u);
		if (process.getuid?.() !== 0) {
			mkdirSync(inaccessible, { mode: 0o700 });
			writeFileSync(join(inaccessible, "descriptor"), "{}", { mode: 0o600 });
			chmodSync(inaccessible, 0o000);
			host = await runEntry(join(inaccessible, "descriptor"), directory);
			assert.match(host.transcript, /EACCES/u);
			assert.doesNotMatch(host.transcript, /owner descriptor unavailable/u);
		}
		assert.equal(host.sentinel, false);
	} finally { if (existsSync(inaccessible)) chmodSync(inaccessible, 0o700); rmSync(directory, { recursive: true, force: true }); }
});

test("a descriptor disappearing between lstat and readFile is an unavailable descriptor", async (t) => {
	const directory = mkdtempSync(join(tmpdir(), "descriptor-race-"));
	const descriptor = join(directory, "owner.json");
	writeFileSync(descriptor, "{}", { mode: 0o600 });
	const original = fsPromises.lstat;
	t.mock.method(fsPromises, "lstat", async (...args: Parameters<typeof original>) => {
		const stat = await original(...args);
		rmSync(descriptor);
		return stat;
	});
	syncBuiltinESMExports();
	try {
		await assert.rejects(serveLocalChildSession(descriptor, async () => { throw new Error("materializer ran"); }), { name: "LocalChildDescriptorUnavailableError" });
	} finally { t.mock.restoreAll(); syncBuiltinESMExports(); rmSync(directory, { recursive: true, force: true }); }
});

test("admission guard retains the same failure for close, timer and an overdue clock", { timeout: 10000 }, async (t) => {
	for (const cause of ["close", "timer", "overdue"] as const) {
		let now = 100;
		if (cause === "overdue") t.mock.method(performance, "now", () => now);
		const owner = await createLocalChildBridgeOwner(invocation(), { modelId, admissionTimeoutMs: cause === "timer" ? 10 : 1000, proveHostExit: async () => {} });
		let actions = 0;
		try {
			owner.assertCanLaunch();
			if (cause === "close") await owner.close();
			if (cause === "timer") await owner.session.catch(() => {});
			if (cause === "overdue") now += 1000;
			let error: unknown;
			try { owner.assertCanLaunch(); actions++; } catch (caught) { error = caught; }
			const sessionError = await owner.session.then(() => undefined, (caught) => caught);
			assert.strictEqual(error, sessionError);
			assert.equal((error as Error).message, cause === "close" ? "Local child admission cancelled." : "Local child host admission timed out.");
			assert.equal(actions, 0);
		} finally { await owner.close(); t.mock.restoreAll(); }
	}
});

test("admission deadline is checked after synchronous ownership proof", { timeout: 10000 }, async (t) => {
	let now = 100;
	t.mock.method(performance, "now", () => now);
	const identity = invocation();
	const owner = await createLocalChildBridgeOwner(identity, { modelId, admissionTimeoutMs: 1000, proveHostExit: async () => {}, onReady() { now += 1000; } });
	const descriptor = JSON.parse(readFileSync(owner.descriptorPath, "utf8"));
	const socket = createConnection(descriptor.socketPath);
	socket.on("error", () => {});
	const decoder = new HerdrPiFrameDecoder();
	const frame = (type: string, fields: Record<string, unknown>) => encodeHerdrPiFrame({ protocol: 1, runId: identity.instanceId, type, ...fields });
	socket.on("connect", () => socket.write(frame("hello", { token: descriptor.token, invocation: identity, pid: process.pid, operations: ["prompt", "steer", "followUp", "abort", "dispose", "settle"], transport: "delta-fragments-v1" })));
	socket.on("data", (chunk) => {
		for (const received of decoder.push(chunk)) if (received.type === "admitted") socket.write(frame("ready", { snapshot: { sessionId: "literal-session", modelId, queued: false, transcript: { start: 0, messages: [], length: 0 } } }));
	});
	try {
		const error = await owner.session.then(() => undefined, (caught) => caught);
		assert.equal(error?.message, "Local child host admission timed out.");
		assert.throws(() => owner.assertCanLaunch(), (caught) => caught === error);
	} finally { socket.destroy(); await owner.close(); t.mock.restoreAll(); }
});

test("unexpected materializer startup errors are not descriptor failures", { timeout: 45000 }, async () => {
	const directory = mkdtempSync(join(tmpdir(), "descriptor-startup-"));
	const owner = await createLocalChildBridgeOwner(invocation(), { modelId, admissionTimeoutMs: 30000, proveHostExit: async () => {} });
	try {
		const host = await runEntry(owner.descriptorPath, directory);
		assert.equal(host.code, 1);
		assert.equal(host.sentinel, true);
		assert.match(host.transcript, /literal unexpected materializer failure/u);
		assert.doesNotMatch(host.transcript, /owner descriptor unavailable/u);
		await assert.rejects(owner.session, /literal unexpected materializer failure/u);
	} finally { await owner.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("timeout cleanup rejection is handled and remains visible to close", { timeout: 10000 }, async (t) => {
	const owner = await createLocalChildBridgeOwner(invocation(), { modelId, admissionTimeoutMs: 50, proveHostExit: async () => {} });
	const cleanupError = new Error("literal descriptor cleanup failure");
	const original = fsPromises.rm;
	t.mock.method(fsPromises, "rm", async (...args: Parameters<typeof original>) => {
		if (args[0] === dirname(owner.descriptorPath)) throw cleanupError;
		return original(...args);
	});
	syncBuiltinESMExports();
	try {
		await assert.rejects(owner.session, /Local child host admission timed out\./u);
		await assert.rejects(owner.close(), error => error === cleanupError);
		await assert.rejects(owner.close(), error => error === cleanupError);
	} finally { t.mock.restoreAll(); syncBuiltinESMExports(); rmSync(dirname(owner.descriptorPath), { recursive: true, force: true }); }
});

for (const mode of ["deadline-before-ready", "ownership-failure"] as const) {
	test(`${mode} keeps the correct admission error`, { timeout: 10000 }, async (t) => {
		let now = 100;
		t.mock.method(performance, "now", () => now);
		const identity = invocation();
		const ownershipError = new Error("literal ownership proof failure");
		let proofs = 0;
		const owner = await createLocalChildBridgeOwner(identity, { modelId, admissionTimeoutMs: 1000, proveHostExit: async () => {}, onReady() {
			proofs++;
			now += 1000;
			throw ownershipError;
		} });
		const descriptor = JSON.parse(readFileSync(owner.descriptorPath, "utf8"));
		const socket = createConnection(descriptor.socketPath);
		socket.on("error", () => {});
		const decoder = new HerdrPiFrameDecoder();
		const frame = (type: string, fields: Record<string, unknown>) => encodeHerdrPiFrame({ protocol: 1, runId: identity.instanceId, type, ...fields });
		socket.on("connect", () => socket.write(frame("hello", { token: descriptor.token, invocation: identity, pid: process.pid, operations: ["prompt", "steer", "followUp", "abort", "dispose", "settle"], transport: "delta-fragments-v1" })));
		socket.on("data", chunk => {
			for (const received of decoder.push(chunk)) if (received.type === "admitted") {
				if (mode === "deadline-before-ready") now += 1000;
				socket.write(frame("ready", { snapshot: { sessionId: "literal-session", modelId, queued: false, transcript: { start: 0, messages: [], length: 0 } } }));
			}
		});
		try {
			const error = await owner.session.then(() => undefined, caught => caught);
			if (mode === "ownership-failure") assert.strictEqual(error, ownershipError);
			else assert.equal(error?.message, "Local child host admission timed out.");
			assert.equal(proofs, mode === "ownership-failure" ? 1 : 0);
			assert.throws(() => owner.assertCanLaunch(), caught => caught === error);
		} finally { socket.destroy(); await owner.close(); t.mock.restoreAll(); }
	});
}

test("descriptor permission failures retain their original error", async (t) => {
	const directory = mkdtempSync(join(tmpdir(), "descriptor-permission-"));
	const descriptor = join(directory, "owner.json");
	writeFileSync(descriptor, "{}", { mode: 0o600 });
	const denied = Object.assign(new Error("literal permission failure"), { code: "EACCES" });
	for (const operation of ["lstat", "readFile"] as const) {
		const original = fsPromises[operation];
		t.mock.method(fsPromises, operation, async (...args: unknown[]) => {
			if (args[0] === descriptor) throw denied;
			return (original as (...args: unknown[]) => Promise<unknown>)(...args);
		});
		syncBuiltinESMExports();
		try { await assert.rejects(serveLocalChildSession(descriptor, async () => { throw new Error("materializer ran"); }), error => error === denied); }
		finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
	}
	rmSync(directory, { recursive: true, force: true });
});
