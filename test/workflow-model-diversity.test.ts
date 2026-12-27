// Issue #79: an arena that asks for several model families must not silently run N copies of one model.
// Drives the real workflow sandbox (runs.all -> host admission) with the executor's model resolver.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runWorkflowScript } from "../src/workflows/scripted-workflow.ts";
import { assertBatchModelDiversity, modelFamily, resolveWorkflowChildLaunchModel } from "../src/runs/shared/model-diversity.ts";

const registry = ["anthropic/claude-sonnet-5.5", "anthropic/claude-opus-5.5", "openrouter/anthropic/claude-sonnet-5.5", "openai-codex/gpt-6.1-sol", "deepseek/deepseek-flash", "cursor/default"]
	.map((fullId) => ({ provider: fullId.split("/")[0]!, id: fullId.slice(fullId.indexOf("/") + 1), fullId }));
// poteto-agent carries the user's agentOverrides model, exactly as discovery hands it to the executor.
const agents = [
	{ name: "poteto-agent", model: "anthropic/claude-sonnet-5.5", source: "user" },
	{ name: "scout", model: "cursor/default", source: "user" },
	{ name: "plain", source: "user" },
	{ name: "gpt-agent", source: "user", model: "openai-codex/gpt-6.1-sol" },
	{ name: "external", source: "user", model: "anthropic/claude-sonnet-5.5", runner: { type: "external-cli" } },
] as never[];
const parentModel = { provider: "anthropic", id: "claude-opus-5.5" };

async function runBatch(items: Array<Record<string, unknown>>, options?: Record<string, unknown>) {
	const launched: string[] = [];
	const script = `return await runs.all(${JSON.stringify(items)}${options ? `, ${JSON.stringify(options)}` : ""});`;
	try {
		const result = await runWorkflowScript({
			script,
			timeoutMs: 20_000,
			admit: (calls, _signal, batch) => {
				if (!batch?.modelDiversity) return;
				assertBatchModelDiversity(batch.modelDiversity, calls.map(({ key, params }) => resolveWorkflowChildLaunchModel({ key, params, workflowDefaults: {}, agents, parentModel, availableModels: registry })));
			},
			launch: async (key) => {
				launched.push(key);
				return { key, ok: true, output: "done" } as never;
			},
			status: async (key) => ({ key, ok: true, output: "" }) as never,
		});
		// runs.all collects a refused admission as { ok: false } per child rather than throwing.
		const errors = [...new Set(result.children.map((child) => child.error).filter(Boolean))];
		return { launched, ...(errors.length ? { error: errors.join("\n") } : {}) };
	} catch (error) {
		return { launched, error: error instanceof Error ? error.message : String(error) };
	}
}

const arena = (models: Array<string | undefined>, agent = "poteto-agent") => models.map((model, index) => ({
	key: `candidate-${"abc"[index]}`, agent, task: "Design the tray daemon.", ...(model ? { model } : {}),
}));

test("reproduction: three poteto-agent candidates resolving to one Sonnet are refused before any launch", async () => {
	const result = await runBatch(arena([undefined, undefined, undefined]), { modelDiversity: { minFamilies: 3 } });
	assert.deepEqual(result.launched, []);
	assert.match(result.error ?? "", /requires 3 distinct model families; only 1 distinct model family resolved/);
	assert.match(result.error ?? "", /candidate-a \(poteto-agent\) -> anthropic\/claude-sonnet-5\.5 \[claude\]/);
});

test("other providers or thinking suffixes of one family do not count as diversity", async () => {
	const result = await runBatch(arena(["anthropic/claude-sonnet-5.5", "openrouter/anthropic/claude-sonnet-5.5", "anthropic/claude-opus-5.5:max"]), { modelDiversity: { minFamilies: 2 } });
	assert.deepEqual(result.launched, []);
	assert.match(result.error ?? "", /only 1 distinct model family/);
});

test("a routing alias cannot prove diversity", async () => {
	const result = await runBatch([...arena(["openai-codex/gpt-6.1-sol"]), { key: "candidate-b", agent: "scout", task: "x" }], { modelDiversity: { minFamilies: 2 } });
	assert.deepEqual(result.launched, []);
	assert.match(result.error ?? "", /cursor\/default' names no known model family/);
});

test("a false child model override resolves to parent rather than the agent model", async () => {
	const result = await runBatch([
		{ key: "candidate-a", agent: "gpt-agent", task: "x", model: false },
		{ key: "candidate-b", agent: "poteto-agent", task: "x" },
	], { modelDiversity: { minFamilies: 2 } });
	assert.deepEqual(result.launched, []);
	assert.match(result.error ?? "", /only 1 distinct model family/);
});

test("external runners with unverified launch models cannot prove family diversity", async () => {
	const result = await runBatch([
		{ key: "candidate-a", agent: "external", task: "x" },
		{ key: "candidate-b", agent: "poteto-agent", task: "x", model: "openai-codex/gpt-6.1-sol" },
	], { modelDiversity: { minFamilies: 2 } });
	assert.deepEqual(result.launched, []);
	assert.match(result.error ?? "", /external.*cannot prove/);
});

test("an unavailable model is refused, never replaced by a fallback", async () => {
	const result = await runBatch(arena(["anthropic/claude-opus-5.5", "openai-codex/gpt-6.1-sol", "google/gemini-9-pro"]), { modelDiversity: { minFamilies: 3 } });
	assert.deepEqual(result.launched, []);
	assert.match(result.error ?? "", /candidate-c \(poteto-agent\) -> \?: Unknown subagent model 'google\/gemini-9-pro'/);
});

test("a genuinely multi-family batch launches every child", async () => {
	const result = await runBatch(arena(["anthropic/claude-opus-5.5:high", "openai-codex/gpt-6.1-sol", "deepseek/deepseek-flash"]), { modelDiversity: { minFamilies: 3 } });
	assert.equal(result.error, undefined);
	assert.deepEqual(result.launched.sort(), ["candidate-a", "candidate-b", "candidate-c"]);
});

test("same-model generation fan-out without a diversity declaration is unaffected", async () => {
	const result = await runBatch(arena([undefined, undefined, undefined]));
	assert.equal(result.error, undefined);
	assert.deepEqual(result.launched.sort(), ["candidate-a", "candidate-b", "candidate-c"]);
});

test("invalid policies are rejected before launch", async () => {
	for (const modelDiversity of [{ minFamilies: 1 }, { minFamilies: 4 }, { minFamilies: 2, extra: true }, "distinct"]) {
		const result = await runBatch(arena(["anthropic/claude-opus-5.5", "openai-codex/gpt-6.1-sol", "deepseek/deepseek-flash"]), { modelDiversity });
		assert.deepEqual(result.launched, [], JSON.stringify(modelDiversity));
		assert.match(result.error ?? "", /modelDiversity/);
	}
	const unknownOption = await runBatch(arena([undefined]), { diversity: { minFamilies: 2 } });
	assert.match(unknownOption.error ?? "", /runs\.all options contain unsupported field 'diversity'/);
});

test("model families ignore provider, nesting and thinking suffix", () => {
	assert.equal(modelFamily("anthropic/claude-sonnet-5.5:max"), "claude");
	assert.equal(modelFamily("openrouter/anthropic/claude-sonnet-5.5"), "claude");
	assert.equal(modelFamily("openai-codex/gpt-6.1-sol"), "gpt");
	assert.equal(modelFamily("openai/o4-mini"), "gpt");
	assert.equal(modelFamily("deepseek/deepseek-flash"), "deepseek");
	assert.equal(modelFamily("cursor/default"), undefined);
	assert.equal(modelFamily("openrouter/auto"), undefined);
	assert.equal(modelFamily("anthropic/claude-auto:high"), undefined);
	assert.equal(modelFamily("google/gemini-auto"), undefined);
});
