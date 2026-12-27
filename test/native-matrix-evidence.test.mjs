import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { verifyMatrixResponses } from "./support/native-matrix-evidence.mjs";

test("failed earlier phase preserves all detached failure evidence before throwing", () => {
	const scratch = mkdtempSync(join(tmpdir(), "native-matrix-evidence-"));
	try {
		const asyncDir = join(scratch, "detached");
		mkdirSync(asyncDir);
		const evidence = {
			"status.json": JSON.stringify({ state: "failed", steps: [{ status: "failed", error: "Codex error: The usage limit has been reached" }] }),
			"events.jsonl": '{"event":"failed","error":"Codex error: The usage limit has been reached"}\n',
			"workflow-receipt.json": '{"state":"failed","runId":"quota-failure"}',
		};
		for (const [name, contents] of Object.entries(evidence)) writeFileSync(join(asyncDir, name), contents);
		const responses = [
			{ stage: "pair", responses: [{ status: "failed", error: "foreground failure" }] },
			{ stage: "async", responses: [{ isError: true, result: { details: { asyncDir } } }] },
		];
		assert.throws(() => verifyMatrixResponses(scratch, responses), /foreground failure/u);
		for (const [name, contents] of Object.entries(evidence)) assert.equal(readFileSync(join(scratch, `async-${name}`), "utf8"), contents);
	} finally { rmSync(scratch, { recursive: true, force: true }); }
});
