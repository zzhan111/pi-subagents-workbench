import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createLocalChildBridgeOwner } from "../src/runs/shared/local-child-bridge.ts";

const root = resolve(import.meta.dirname, "..");
const verifySettlement = process.argv.includes("--settlement");
const scratch = mkdtempSync(join(tmpdir(), "pi-actual-interactive-"));
const agentDir = join(scratch, "agent");
const cwd = join(scratch, "workspace");
mkdirSync(join(agentDir, "agents"), { recursive: true });
mkdirSync(cwd);
if (process.argv.includes("--custom-theme")) {
	mkdirSync(join(agentDir, "themes"));
	const theme = JSON.parse(readFileSync(join(root, "native-host/node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/dark.json"), "utf8"));
	writeFileSync(join(agentDir, "themes/workbench-proof.json"), JSON.stringify({ ...theme, name: "workbench-proof" }));
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "workbench-proof" }));
}
copyFileSync(join(process.env.PSTACK_PACKAGE_ROOT ?? join(root, "verification-tools/node_modules/@mccune1224/pi-pstack"), "agents/poteto-agent.md"), join(agentDir, "agents/poteto-agent.md"));
const identityPath = join(scratch, "process.json");
const logPath = join(scratch, "proof.jsonl");
const transcriptPath = join(scratch, "terminal.bin");
const invocation = { instanceId: crypto.randomUUID(), parentSessionId: "actual-host-proof-parent", runId: "actual-host-proof", childIndex: 0, agent: "poteto-agent" };
let relay;
let exited;
const entries = () => existsSync(logPath) ? readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
const waitFor = async (predicate) => {
	const deadline = Date.now() + 30000;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(`Actual host proof timed out. Evidence: ${scratch}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
};
let resolveKeyboardShutdown, rejectKeyboardShutdown;
const keyboardShutdown = new Promise((resolve, reject) => { resolveKeyboardShutdown = resolve; rejectKeyboardShutdown = reject; });
const owner = await createLocalChildBridgeOwner(invocation, {
	onShutdownRequested() {
		void (async () => {
			const child = await owner.session;
			child.shutDown = true;
			await child.abort();
			await child.dispose();
		})().then(resolveKeyboardShutdown, rejectKeyboardShutdown);
	},
	modelId: "openai/gpt-6.1-sol",
	proveHostExit: async (pid) => {
		const identity = JSON.parse(readFileSync(identityPath, "utf8"));
		assert.equal(pid, identity.hostPid);
		const terminal = await Promise.race([exited, new Promise((_, reject) => setTimeout(() => reject(new Error("Native host did not exit after acknowledged shutdown.")), 10000).unref())]);
		assert.equal(terminal.code, 0);
		assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
		assert.throws(() => process.kill(identity.relayPid, 0), { code: "ESRCH" });
	},
});
let stderr = "";
let result;
try {
	const env = { ...process.env };
	for (const key of Object.keys(env)) if (/^(HERDR_|PI_SUBAGENT_|PI_INTERCOM_)/u.test(key)) delete env[key];
	Object.assign(env, { PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_TELEMETRY: "0", TERM: "xterm-256color", ACTUAL_HOST_PROOF_LOG: logPath });
	relay = spawn("python3", [join(root, "test/support/actual-host-pty.py"), identityPath, transcriptPath, process.execPath, "--experimental-strip-types", join(root, "native-host/entry.mjs"), owner.descriptorPath, join(root, "test/support/actual-interactive-materializer.ts")], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
	exited = new Promise((resolve, reject) => { relay.once("error", reject); relay.once("exit", (code, signal) => resolve({ code, signal })); });
	relay.stderr.on("data", (chunk) => { stderr += chunk; });
	const session = await Promise.race([owner.session, exited.then(({ code, signal }) => { throw new Error(`Actual SDK host exited before admission (${code ?? signal}). Evidence: ${scratch}`); })]);
	const identity = JSON.parse(readFileSync(identityPath, "utf8"));
	assert.equal(readlinkSync(`/proc/${identity.hostPid}/fd/0`), identity.terminal);
	assert.equal(readlinkSync(`/proc/${identity.hostPid}/fd/1`), identity.terminal);
	assert.ok(readFileSync(`/proc/${identity.hostPid}/cmdline`, "utf8").split("\0").includes(owner.descriptorPath));
	const stat = readFileSync(`/proc/${identity.hostPid}/stat`, "utf8");
	assert.equal(Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]), identity.relayPid);
	const starts = entries().filter((entry) => entry.type === "start");
	assert.equal(starts.length, 1, "bindExtensions must emit session_start exactly once");
	assert.equal(starts[0].hasUI, true);
	assert.equal(starts[0].sessionId, session.sessionId);
	assert.ok(starts[0].tools.includes("subagent"), "unchanged poteto tool plan retains native subagent");
	assert.match(starts[0].prompt, /<active_agent name="poteto-agent"\/>/u);
	assert.match(starts[0].prompt, /Read the `poteto-mode` skill/u);
	await session.prompt("/actual-host-proof owner");
	relay.stdin.write("/actual-host-proof keyboard\r");
	await waitFor(() => entries().some((entry) => entry.type === "command" && entry.args === "keyboard"));
	await session.prompt("/actual-host-proof large");
	const large = session.messages.find((message) => message.customType === "actual-host-large-transcript");
	assert.equal(large?.content, '🧪\\"\n'.repeat(200000));
	assert.ok(Buffer.byteLength(JSON.stringify(large)) > 1024 * 1024, "actual SDK transcript entry exceeds one physical frame");
	await session.prompt("/actual-host-proof error");
	assert.match(readFileSync(`${logPath}.transcript.jsonl`, "utf8"), /literal host extension error/u);
	if (!verifySettlement) {
		const queueSnapshots = [];
		const unsubscribeQueue = session.subscribe((event) => {
			if (event.type === "queue_update") queueSnapshots.push(session.hasQueuedMessages());
		});
		await session.steer("literal steering input");
		await session.followUp("literal follow-up input");
		unsubscribeQueue();
		assert.deepEqual(queueSnapshots, [true, true], "queue_update must carry the queue state at that event, not the older agent queue");
		assert.equal(session.hasQueuedMessages(), true);
		await session.prompt("/actual-host-proof queued");
		assert.equal(entries().find((entry) => entry.type === "command" && entry.args === "queued").queued, true);
	} else {
		await session.prompt("/actual-host-proof queued");
		assert.equal(session.hasQueuedMessages(), false);
	}
	const holding = session.prompt("/actual-host-proof hold");
	await waitFor(() => entries().some((entry) => entry.type === "command" && entry.args === "hold"));
	await session.abort();
	await holding;
	if (verifySettlement) {
		relay.stdin.write("/actual-host-proof hold\r");
		await waitFor(() => entries().filter((entry) => entry.type === "command" && entry.args === "hold").length === 2);
		let settled = false;
		const settling = session.settle().then(() => { settled = true; });
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.equal(settled, false, "settlement must wait for the already accepted keyboard command");
		await settling;
	} else {
		relay.stdin.write("/quit\r");
		await keyboardShutdown;
		assert.equal(session.shutDown, true, "keyboard quit must use the owner lifecycle rather than exiting independently");
	}
	await session.dispose();
	assert.equal(entries().filter((entry) => entry.type === "shutdown").length, 1);
	assert.equal(entries().filter((entry) => entry.type.startsWith("unexpected-")).length, 0, "no agent or provider request may run in this proof");
	const commands = entries().filter((entry) => entry.type === "command");
	assert.deepEqual(commands.map((entry) => entry.args), ["owner", "keyboard", "large", "error", "queued", "hold", ...(verifySettlement ? ["hold"] : [])]);
	assert.ok(commands.every((entry) => entry.sessionId === session.sessionId && entry.hasUI));
	assert.equal(existsSync(owner.descriptorPath), false);
	result = { passed: true, invocation, identity: JSON.parse(readFileSync(identityPath, "utf8")), sessionId: session.sessionId, modelId: session.modelId, commands: commands.map((entry) => entry.args), zeroModelTurns: true, keyboardShutdownAcknowledged: !verifySettlement, keyboardSettlementAcknowledged: verifySettlement, largeTranscriptBytes: Buffer.byteLength(JSON.stringify(large)), scratch };
} finally {
	await owner.close();
	if (exited) {
		const timeout = setTimeout(() => {
			const identity = JSON.parse(readFileSync(identityPath, "utf8"));
			try {
				const argv = readFileSync(`/proc/${identity.hostPid}/cmdline`, "utf8").split("\0");
				if (argv.includes(owner.descriptorPath)) process.kill(identity.hostPid, "SIGKILL");
			} catch (error) { if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error; }
		}, 10000);
		await exited;
		clearTimeout(timeout);
	}
	writeFileSync(join(scratch, "relay-stderr.log"), stderr);
	console.log(JSON.stringify(result ?? { passed: false, scratch, stderr }, null, 2));
}
