import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { peerPaths } from "../native-host/peer-paths.mjs";
import { pathToFileURL } from "node:url";

process.env.JITI_ALIAS = JSON.stringify(peerPaths);
process.env.PI_ASYNC_NATIVE_RUNNER = "1";
process.env.PI_OFFLINE = "1";
const scratch = mkdtempSync(join(tmpdir(), "pi-canonical-native-"));
process.env.PI_CODING_AGENT_DIR = scratch;
await import("../runner-peer-preload.mjs");
const { buildInProcessChildLaunch, createReportedChildSessionInput, canonicalChildOwner } = await import("../src/runs/shared/child-launch.ts");
const { materializeCanonicalChild } = await import("../src/runs/shared/canonical-child-launch.ts");
const { captureProviderContract, verifyProviderContract, dataOnly } = await import("../native-host/provider-contract.ts");
const sdk = await import(pathToFileURL(peerPaths["@earendil-works/pi-coding-agent"]).href);
const watchdog = [], errors = [];
const built = buildInProcessChildLaunch({
	cwd: scratch, host: "parent", sessionEnabled: false, model: "openai-codex/gpt-6.1-sol:high",
	childAgentName: "poteto-agent", childIndex: 0, runId: "canonical-test", parentSessionId: "original-owner",
	orchestratorIntercomTarget: "original-supervisor", tools: ["read", "subagent", "contact_supervisor"],
	inheritProjectContext: true, inheritGlobalContext: false, inheritSkills: true,
	systemPrompt: "literal original policy", systemPromptMode: "replace", maxSubagentDepth: 3,
	watchdogStatus: (value) => watchdog.push(value),
	structuredOutput: { schema: { type: "object" } },
});
const launch = createReportedChildSessionInput(built, { writeStderrLine: (value) => errors.push(value) });
const owner = canonicalChildOwner(launch);
const retainedServices = { model: { provider: "openai-codex", id: "gpt-6.1-sol" }, modelRegistry: { retained: true }, sessionId: "literal-retained-child-session" };
owner.retainCompletionIntentContext(retainedServices);
assert.equal(built.capture.completionIntentContext(), retainedServices);
assert.equal(built.capture.completionIntentContext().sessionId, "literal-retained-child-session");
const descriptor = JSON.parse(JSON.stringify(dataOnly(owner.descriptor())));
assert.equal(descriptor.runtime.orchestratorSessionId, "original-owner");
assert.equal(descriptor.runtime.orchestratorTarget, "original-supervisor");
assert.equal(descriptor.runtime.fanoutChild, true);
assert.equal(descriptor.runtime.maxDepth, 3);
assert.deepEqual(descriptor.session.tools, launch.tools);
assert.equal(descriptor.session.systemPrompt, launch.systemPrompt);
const host = materializeCanonicalChild(descriptor, owner.receive);
const diagnostic = { required: ["read"], available: [], missing: ["read"] };
host.launch.runtime.toolDiagnostic(diagnostic);
assert.deepEqual(built.capture.toolDiagnostic(), diagnostic);
host.launch.runtime.toolDiagnostic(undefined);
assert.equal(built.capture.toolDiagnostic(), undefined);
host.launch.runtime.runtimeAcknowledgements(["extension-one"]);
assert.ok(JSON.stringify(built.capture.runtimeAcknowledgedExtensions()).includes("extension-one"));
host.launch.runtime.structuredOutput.capture({ literal: 7 }, { accepted: true });
assert.deepEqual(built.capture.structuredOutput(), { called: true, value: { literal: 7 }, acceptanceReport: { accepted: true }, acceptanceReportProvided: true });
host.launch.runtime.watchdogStatus({ type: "literal-watchdog" });
assert.deepEqual(watchdog, [{ type: "literal-watchdog" }]);
host.launch.onExtensionError({ extensionPath: "literal-extension", event: "literal-event", error: new Error("literal-failure") });
assert.match(errors[0], /literal-failure/u);
owner.receive({ kind: "drain-held", value: true });
assert.equal(built.capture.finalDrainHeld(), true);
owner.receive({ kind: "drain-held", value: false });
assert.equal(built.capture.finalDrainHeld(), false);
assert.throws(() => canonicalChildOwner({ ...launch }), /canonical launch/u);
launch.hooks.push({ name: "arbitrary", factory() {} });
assert.throws(() => owner.descriptor(), /changed after construction/u);
let getterCalls = 0;
assert.throws(() => dataOnly({ get secret() { getterCalls++; return 1; } }), /data fields/u);
assert.equal(getterCalls, 0);
assert.throws(() => dataOnly({ nested: { streamSimple() {} } }), /executable/u);
const runtime = await sdk.ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
runtime.registerProvider("openai-codex", { api: "openai-codex-responses", streamSimple() { throw new Error("must not execute"); } });
await assert.rejects(captureProviderContract(new sdk.ModelRegistry(runtime), "openai-codex/gpt-6.1-sol"), /Executable registered provider/u);
writeFileSync(join(scratch, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "literal-unit-test-key-not-a-credential" } }));
const source = new sdk.ModelRegistry(await sdk.ModelRuntime.create());
const contract = await captureProviderContract(source, "openai/gpt-6.1-sol");
source.registerProvider("cursor", { api: "openai-responses", streamSimple() { throw new Error("must not execute"); } });
const projected = await captureProviderContract(source, "openai/gpt-6.1-sol");
assert.deepEqual(projected.unportedProviders, ["cursor"]);
assert.ok(!projected.configs.some(([id]) => id === "cursor"));
assert.equal(projected.modelRef, contract.modelRef);
const { default: productionSession } = await import("../native-host/production-session.ts");
for (const scenario of ["executable-unrelated", "data-only-unrelated", "data-only-selected", "executable-selected"]) {
	const runner = buildInProcessChildLaunch({
		cwd: scratch, host: "runner", sessionEnabled: false, model: "openai/gpt-6.1-sol",
		childAgentName: "poteto-agent", childIndex: 0, runId: "literal-runner", parentSessionId: "literal-runner-owner",
		tools: ["read"], systemPrompt: "literal runner policy", systemPromptMode: "replace", maxSubagentDepth: 3,
	});
	const descriptor = canonicalChildOwner(createReportedChildSessionInput(runner)).descriptor();
	const events = [], captures = [];
	const child = await productionSession({ parentSessionId: "literal-runner-owner", runId: "literal-runner", agent: "poteto-agent", childIndex: 0 }, {
		data: { descriptor, providers: contract },
		capture: (record) => { events.push(record.kind); captures.push(record); },
		flushCaptures: async () => {},
	}, {
		async create(launch) {
			const registry = launch.parentProviderRegistry;
			launch.hooks.find(({ name }) => name === "pi-subagents:completion-intent").factory({ on(event, handler) {
				assert.equal(event, "session_start");
				handler({}, { model: registry.find("openai", "gpt-6.1-sol"), modelRegistry: registry, sessionManager: { getSessionId: () => "literal-runner-session" } });
			} });
			return { async dispose() {
				events.push("disposed");
				registry.registerProvider(scenario.endsWith("-selected") ? "openai" : "cursor", {
					api: "openai-responses", baseUrl: "https://completion.fixture.invalid",
					...(scenario.startsWith("executable-") ? { streamSimple() { throw new Error("must not execute"); } } : {}),
				});
				if (scenario === "executable-unrelated") {
					const unported = await captureProviderContract(registry, "openai/gpt-6.1-sol");
					assert.deepEqual(unported.unportedProviders, ["cursor"]);
					assert.ok(!unported.configs.some(([id]) => id === "cursor"));
				}
			} };
		},
	});
	if (scenario === "executable-selected") {
		await assert.rejects(child.dispose(), /Executable registered provider/u);
		assert.deepEqual(events, ["disposed"]);
		assert.deepEqual(captures, []);
	} else {
		await child.dispose(); await child.dispose();
		assert.deepEqual(events, ["disposed", "completion-services"]);
		assert.equal(captures[0].sessionId, "literal-runner-session");
		assert.equal(captures[0].providers.modelRef, "openai/gpt-6.1-sol");
		assert.deepEqual(captures[0].providers.configs.map(([id]) => id), scenario === "data-only-selected" ? ["openai"] : []);
		const retained = await verifyProviderContract(captures[0].providers, false);
		const model = retained.find("openai", "gpt-6.1-sol");
		assert.equal(model.provider, "openai");
		assert.equal(model.id, "gpt-6.1-sol");
		assert.equal((await retained.getApiKeyAndHeaders(model)).apiKey, "literal-unit-test-key-not-a-credential");
		if (scenario === "data-only-selected") assert.equal(model.baseUrl, "https://completion.fixture.invalid");
	}
}
const { createScheduledRunManager } = await import("../src/runs/background/scheduled-runs.ts");
const timers = new Map();
let now = Date.parse("2026-10-18T00:00:00Z"), launches = 0, timerId = 0;
const scheduler = createScheduledRunManager({
	config: {}, storeRoot: join(scratch, "schedules"), now: () => now,
	timers: { setTimeout(callback) { const id = ++timerId; timers.set(id, callback); return id; }, clearTimeout(id) { timers.delete(id); } },
	async launch() { launches++; return { content: [], details: { asyncId: "literal-scheduled-async", mode: "workflow", results: [] } }; },
});
const schedule = await scheduler.handleToolCall({ action: "schedule.create", id: "literal-schedule", every: "1m", workflowScript: 'return runs.run("review", { agent: "reviewer", task: "Read only" });' }, { cwd: scratch, sessionManager: { getSessionId: () => "literal-scheduler-owner", getSessionFile: () => undefined } });
assert.notEqual(schedule.isError, true, JSON.stringify(schedule));
assert.equal(timers.size, 1);
const staleTimer = [...timers.values()][0];
scheduler.suspend();
assert.equal(timers.size, 0);
now += 60000; staleTimer(); await new Promise((resolve) => setImmediate(resolve));
assert.equal(launches, 0);
scheduler.resume();
assert.equal(timers.size, 1);
[...timers.values()][0](); await new Promise((resolve) => setImmediate(resolve));
assert.equal(launches, 1);
assert.deepEqual([...scheduler.observedCompletionRunIds()], ["literal-scheduled-async"]);
scheduler.suspend();
assert.equal(timers.size, 0);
assert.deepEqual([...scheduler.observedCompletionRunIds()], ["literal-scheduled-async"]);
scheduler.handleAsyncCompletion({ runId: "literal-scheduled-async", success: true });
assert.deepEqual([...scheduler.observedCompletionRunIds()], []);
assert.equal(timers.size, 0);
scheduler.stop();
console.log("PASS: canonical captures; completion survives unrelated executable providers and retains selected model/config/auth; selected executable providers reject; shutdown runs once; scheduler suspension fences stale timers and retains active completions. Zero model turns.");
