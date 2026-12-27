import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ScheduledRunManager } from "../src/runs/background/scheduled-runs.ts";

test("scheduler exposes admitted launches before async attachment and through failure", async () => {
	const directory = mkdtempSync(join(tmpdir(), "workbench-scheduler-"));
	let rejectLaunch: (error: Error) => void = () => { throw new Error("launch not admitted"); };
	const manager = new ScheduledRunManager({
		config: {},
		storeRoot: join(directory, "schedules"),
		launch: () => new Promise((_resolve, reject) => { rejectLaunch = reject; }),
	});
	const ctx = { cwd: directory, sessionManager: { getSessionId: () => "owner", getSessionFile: () => undefined } } as ExtensionContext;
	try {
		const created = await manager.handleToolCall({ action: "schedule.create", id: "pending", every: "1h", workflowScript: "return 1;" }, ctx);
		assert.equal(created.isError, undefined, JSON.stringify(created));
		assert.equal(manager.hasLiveLaunches(), false);
		const launch = manager.handleToolCall({ action: "schedule.run", id: "pending" }, ctx);
		assert.equal(manager.hasLiveLaunches(), true);
		assert.equal(manager.observedCompletionRunIds().size, 0);
		manager.suspend();
		assert.equal(manager.hasLiveLaunches(), true);
		rejectLaunch(new Error("injected failure"));
		await launch;
		assert.equal(manager.hasLiveLaunches(), false);
		manager.resume();
	} finally {
		manager.stop();
		rmSync(directory, { recursive: true, force: true });
	}
});
