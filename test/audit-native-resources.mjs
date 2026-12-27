import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const directory = resolve(process.argv[2] ?? "");
assert.ok(process.argv[2], "Pass the retained native evidence directory.");
const fields = ({ pane_id, terminal_id, tab_id, workspace_id, focused }) => ({ pane_id, terminal_id, tab_id, workspace_id, focused });
const before = JSON.parse(readFileSync(join(directory, "before.json"), "utf8"));
const current = JSON.parse(execFileSync(process.env.HERDR_BIN_PATH ?? "herdr", ["pane", "list"], { encoding: "utf8", timeout: 10000 })).result.panes.map(fields);
const records = readFileSync(join(directory, "instances.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
const latest = new Map(records.map((record) => [record.invocation.instanceId, record]));
assert.ok(latest.size > 0);
for (const record of latest.values()) {
	assert.equal(record.state, "closed", record.invocation.instanceId);
	assert.ok(!current.some((pane) => pane.pane_id === record.pane.pane_id || pane.terminal_id === record.pane.terminal_id));
	assert.equal(existsSync(record.descriptorPath), false, record.descriptorPath);
	if (record.pid) assert.throws(() => process.kill(record.pid, 0), { code: "ESRCH" });
}
const identities = (panes) => panes.map(({ focused, ...identity }) => identity);
assert.deepEqual(identities(current), identities(before), "Pinned main, foreign panes, tabs and workspace identities must be unchanged.");
const afterFile = join(directory, "after.json");
if (existsSync(afterFile)) assert.deepEqual(JSON.parse(readFileSync(afterFile, "utf8")), before, "Recorded end-of-run focus and inventories must match the baseline.");
console.log(JSON.stringify({ result: "PASS", directory, closedInvocations: latest.size, readyHosts: records.filter(({ state }) => state === "ready").length, endOfRunFocusVerified: existsSync(afterFile), currentFocusMatchesRecordedBaseline: JSON.stringify(current) === JSON.stringify(before), current }, null, 2));
