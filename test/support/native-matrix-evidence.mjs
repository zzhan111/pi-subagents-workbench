import assert from "node:assert/strict";
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function archiveMatrixResponses(scratch, responses) {
	for (const phase of responses) for (const response of phase.responses) {
		const asyncDir = response.result?.details?.asyncDir;
		if (!asyncDir) continue;
		for (const name of ["status.json", "events.jsonl", "workflow-receipt.json"]) if (existsSync(join(asyncDir, name))) copyFileSync(join(asyncDir, name), join(scratch, `${phase.stage}-${name}`));
	}
}

export function verifyMatrixResponses(scratch, responses) {
	archiveMatrixResponses(scratch, responses);
	for (const phase of responses) {
		if (phase.stage === "async") {
			const response = phase.responses[0];
			assert.equal(response.isError, false, JSON.stringify(response));
			const asyncDir = response.result.details.asyncDir;
			const status = JSON.parse(readFileSync(join(asyncDir, "status.json"), "utf8"));
			assert.equal(status.state, "complete", JSON.stringify(status));
			assert.equal(status.steps.length, 3);
			assert.deepEqual(status.steps.map(({ status }) => status), ["completed", "completed", "completed"]);
		} else for (const response of phase.responses) {
			assert.equal(response.status, "completed", JSON.stringify(response)); assert.ok(response.usage.turns > 0); assert.match(response.result.text, /80/u);
		}
	}
}
