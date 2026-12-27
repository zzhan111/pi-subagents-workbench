// A default Pi install can leave ~/.pi/agent at mode 0755. Herdr pane allocation must still work there,
// while a parent that others can write, or a lock directory that is not private, is still refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { withHerdrPaneAllocationLock } from "../src/runs/shared/placement-host.ts";

function withAgentDir(mode: number, run: (agentDir: string) => Promise<void>) {
	return async () => {
		const root = mkdtempSync(join(tmpdir(), "agent-dir-mode-"));
		const agentDir = join(root, "agent");
		mkdirSync(agentDir);
		chmodSync(agentDir, mode);
		const prior = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		try { await run(agentDir); } finally {
			if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior;
			rmSync(root, { recursive: true, force: true });
		}
	};
}

test("a 0755 agent directory, as Pi creates it, still allows pane allocation", withAgentDir(0o755, async (agentDir) => {
	assert.equal(await withHerdrPaneAllocationLock("k", async () => "ok"), "ok");
	assert.equal(statSync(agentDir).mode & 0o777, 0o755, "the agent directory's mode is left as it was");
	assert.equal(statSync(join(agentDir, "pi-subagents", "herdr-allocation-locks")).mode & 0o777, 0o700);
}));

test("an existing 0755 pi-subagents directory is accepted too", withAgentDir(0o755, async (agentDir) => {
	mkdirSync(join(agentDir, "pi-subagents"));
	chmodSync(join(agentDir, "pi-subagents"), 0o755);
	assert.equal(await withHerdrPaneAllocationLock("k", async () => "ok"), "ok");
}));

test("an agent directory that others can write is refused", { skip: process.platform === "win32" }, withAgentDir(0o777, async () => {
	await assert.rejects(withHerdrPaneAllocationLock("k", async () => "ok"), /group and others cannot write/);
}));

test("a lock directory that is not private is refused", { skip: process.platform === "win32" }, withAgentDir(0o755, async (agentDir) => {
	mkdirSync(join(agentDir, "pi-subagents", "herdr-allocation-locks"), { recursive: true });
	chmodSync(join(agentDir, "pi-subagents", "herdr-allocation-locks"), 0o755);
	await assert.rejects(withHerdrPaneAllocationLock("k", async () => "ok"), /mode-0700/);
}));
