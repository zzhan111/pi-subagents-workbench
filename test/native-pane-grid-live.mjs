import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { allocateOwned, closeOwned, herdr, pause, alive, owned } from "../native-host/pane-owner.ts";
import { planGrid, verifyGeometry, gridRpc } from "../native-host/pane-grid.ts";
import { createNativeWorkbench } from "../src/runs/shared/native-workbench.ts";

const evidence = resolve(process.argv[2] ?? "");
assert.ok(evidence.startsWith("/tmp/pi-equal-layout-evidence/"), "Evidence must stay in the authorized directory.");
assert.equal(process.env.HERDR_ENV, "1");
assert.ok(!existsSync(evidence), "Use a fresh evidence directory.");
mkdirSync(evidence, { recursive: true, mode: 0o700 });
process.env.HERDR_PANE_ID = "w2:pAD";
process.env.HERDR_TAB_ID = "w2:t3E";
process.env.HERDR_WORKSPACE_ID = "w2";
process.env.PI_CODING_AGENT_DIR = join(evidence, "agent-private");
mkdirSync(process.env.PI_CODING_AGENT_DIR, { mode: 0o700 });
process.env.PI_NATIVE_WORKBENCH_DIR = join(evidence, "registry");
process.env.PI_NATIVE_CHILD_EVIDENCE = join(evidence, "lifecycle.jsonl");
createNativeWorkbench("zero-model-pane-geometry", process.env.PI_NATIVE_WORKBENCH_DIR);
const initial = herdr("pane", "get", "w2:pAD").pane;
assert.deepEqual(herdr("pane", "layout", "--pane", initial.pane_id).layout.panes.map(p => p.pane_id), [initial.pane_id]);
const records = [], processes = new Map();
const start = pid => readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")[19];
function checkProcesses() {
	return records.map(record => {
		const proof = processes.get(record.pane.pane_id);
		assert.ok(proof && alive(proof.pid));
		assert.equal(start(proof.pid), proof.start);
		assert.match(readFileSync(`/proc/${proof.pid}/cmdline`, "utf8"), /sleep\x00600/);
		const pane = owned(record);
		assert.equal(pane.terminal_id, proof.terminalId);
		return { paneId: pane.pane_id, terminalId: pane.terminal_id, ...proof, alive: true };
	});
}
let step = 0;
async function capture() {
	const snapshot = herdr("pane", "layout", "--pane", initial.pane_id).layout;
	const ids = records.map(r => r.pane.pane_id);
	verifyGeometry(snapshot, initial.pane_id, ids, planGrid(snapshot.area, initial.pane_id, ids));
	const proof = { step: step++, count: records.length, geometry: snapshot, tree: await gridRpc("layout.export", { tab_id: initial.tab_id }), processes: checkProcesses(), sample: execFileSync(process.env.HERDR_BIN_PATH ?? "herdr", ["pane", "read", records.at(-1)?.pane.pane_id ?? initial.pane_id, "--lines", "5"], { encoding: "utf8" }), assertions: { mainAtLeastHalf: true, equalDimensions: true, rowMajorOrdering: true, noOverlap: true, identityAndSleepPreserved: true } };
	writeFileSync(join(evidence, `step-${String(proof.step).padStart(2, "0")}-count-${proof.count}.json`), JSON.stringify(proof, null, 2));
	appendFileSync(join(evidence, "steps.jsonl"), JSON.stringify(proof) + "\n");
	console.log(`PASS step=${proof.step} count=${proof.count} main=${snapshot.panes.find(p => p.pane_id === initial.pane_id).rect.width}/${snapshot.area.width} live=${proof.processes.map(p => p.pid).join(",")}`);
}
async function stop(record) {
	const proof = processes.get(record.pane.pane_id);
	if (proof && alive(proof.pid)) {
		assert.equal(start(proof.pid), proof.start);
		process.kill(proof.pid, "SIGTERM");
		while (alive(proof.pid)) await pause();
	}
	await closeOwned(record);
}
try {
	for (let i = 1; i <= 6; i++) {
		const record = await allocateOwned({ instanceId: `geometry-child-${String(i).padStart(3, "0")}` }, process.cwd());
		records.push(record);
		herdr("pane", "run", record.pane.pane_id, `printf 'geometry-child-${i} sleep 600\\n'; sleep 600`);
		const deadline = Date.now() + 10000;
		for (;;) {
			const info = herdr("pane", "process-info", "--pane", record.pane.pane_id).process_info;
			const sleep = info.foreground_processes.find(p => p.argv?.[0]?.endsWith("sleep") && p.argv?.[1] === "600");
			if (sleep) { processes.set(record.pane.pane_id, { pid: sleep.pid, start: start(sleep.pid), terminalId: record.pane.terminal_id }); break; }
			assert.ok(Date.now() < deadline, "Sleep became the foreground process.");
			await pause();
		}
		await capture();
	}
	herdr("tab", "focus", initial.tab_id);
	await new Promise(resolve => setTimeout(resolve, 500));
	execFileSync("grim", [join(evidence, "six-children.png")]);
	while (records.length) {
		checkProcesses();
		const record = records.at(-1);
		await stop(record);
		records.pop();
		await capture();
	}
	const sourceHashes = Object.fromEntries(["pane-grid.ts", "pane-owner.ts", "backend.ts", "cli-runner.ts"].map(file => [file, createHash("sha256").update(readFileSync(new URL(`../native-host/${file}`, import.meta.url))).digest("hex")]));
	const final = herdr("pane", "get", initial.pane_id).pane;
	assert.equal(final.terminal_id, initial.terminal_id);
	assert.deepEqual(herdr("pane", "layout", "--pane", initial.pane_id).layout.panes.map(p => p.pane_id), [initial.pane_id]);
	writeFileSync(join(evidence, "final.json"), JSON.stringify({ initial, final, steps: step, modelCalls: 0, mainPreserved: true, sourceHashes }, null, 2));
} finally {
	while (records.length) { const record = records.at(-1); await stop(record); records.pop(); }
}
