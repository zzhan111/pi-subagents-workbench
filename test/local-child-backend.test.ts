import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createLocalBackendChildSessionFactory } from "../src/runs/shared/local-child-backend.ts";
import type { ChildSessionFactory, ChildSessionLaunch } from "../src/runs/shared/child-session.ts";
import { state } from "./support/local-backend-fixture.mjs";

const modulePath = fileURLToPath(new URL("./support/local-backend-fixture.mjs", import.meta.url));
const fallback: ChildSessionFactory = {
	async create() { throw new Error("Fallback must not execute"); },
	async dispose() { throw new Error("Fallback must not dispose"); },
};
function launch(agent = "poteto-agent", childIndex = 0): ChildSessionLaunch {
	return {
		cwd: process.cwd(), storage: { kind: "memory" }, model: "openai-codex/gpt-6.1-sol",
		tools: ["read", "bash", "contact_supervisor", "subagent"], excludeTools: ["secret"],
		extensionPaths: ["/required/extension.ts"], ambientExtensions: false,
		hooks: [{ name: "policy", factory() {} }], noSkills: false, noContextFiles: false,
		systemPrompt: "Preserve the real policy", processEnv: { BINDING: "sentinel" },
		runtime: {
			parentSessionId: "parent-session", runId: "native-run", childIndex, agent,
			depth: 1, fanoutChild: true, fast: false, waitTool: { enabled: true },
			hasPendingSupervisorRequest: () => true,
			requiredTools: ["contact_supervisor", "subagent"],
		},
	};
}

beforeEach(() => {
	state.events.length = 0;
	state.inputs.length = 0;
	state.deny = false;
	state.failDispose = false;
	state.gate = undefined;
});

test("no opt-in returns the ordinary native factory unchanged", () => {
	assert.equal(createLocalBackendChildSessionFactory(fallback, undefined), fallback);
	assert.deepEqual(state.events, []);
});

test("preflight rejects before create, prompt, or fallback with complete policy intact", async () => {
	state.deny = true;
	const factory = createLocalBackendChildSessionFactory(fallback, modulePath);
	const input = launch();
	await assert.rejects(factory.create(input), /Unsupported native launch contract/);
	assert.deepEqual(state.events, ["backend-created", "preflight"]);
	assert.equal(state.inputs[0].launch, input);
	assert.equal(state.inputs[0].launch.hooks[0].factory, input.hooks[0].factory);
	assert.equal(state.inputs[0].launch.runtime.hasPendingSupervisorRequest(), true);
	assert.deepEqual(state.inputs[0].launch.tools, ["read", "bash", "contact_supervisor", "subagent"]);
	assert.equal(state.inputs[0].launch.model, "openai-codex/gpt-6.1-sol");
	await factory.dispose();
	assert.equal(state.events.at(-1), "backend-dispose");
});

test("two same-name leaves and a reviewer receive distinct exact identities and fresh next round", async () => {
	const factory = createLocalBackendChildSessionFactory(fallback, modulePath);
	assert.deepEqual(state.events, [], "configuration alone must allocate nothing");
	const children = await Promise.all([factory.create(launch()), factory.create(launch("poteto-agent", 1)), factory.create(launch("reviewer", 2))]);
	assert.equal(new Set(state.inputs.map((input) => input.invocation.instanceId)).size, 3);
	assert.deepEqual(state.inputs.map((input) => [input.invocation.parentSessionId, input.invocation.runId, input.invocation.childIndex, input.invocation.agent]), [
		["parent-session", "native-run", 0, "poteto-agent"],
		["parent-session", "native-run", 1, "poteto-agent"],
		["parent-session", "native-run", 2, "reviewer"],
	]);
	assert.equal(Object.isFrozen(state.inputs[0].invocation), true);
	await Promise.all(children.map((child) => child.dispose()));
	const next = await factory.create(launch());
	assert.notEqual(next.sessionId, children[0].sessionId);
	await next.dispose();
	await factory.dispose();
	assert.equal(state.events.filter((event) => event === "child-dispose").length, 4);
});

test("all session controls, results, subscription, and placement remain authoritative", async () => {
	const factory = createLocalBackendChildSessionFactory(fallback, modulePath);
	const child = await factory.create(launch());
	const events: unknown[] = [];
	const unsubscribe = child.subscribe((event) => events.push(event));
	assert.deepEqual(events, [{ type: "fixture" }]);
	await child.prompt("one prompt");
	await child.steer("steer");
	await child.followUp("follow up");
	assert.equal(child.hasQueuedMessages!(), true);
	assert.deepEqual(child.messages, [{ role: "assistant", content: "sentinel" }]);
	assert.equal(child.modelId, "openai-codex/gpt-6.1-sol");
	assert.deepEqual(child.placementSnapshot, { paneId: child.sessionId });
	unsubscribe();
	await Promise.all([child.dispose(), child.dispose()]);
	await factory.dispose();
	assert.deepEqual(state.events, ["backend-created", "preflight", "create", ["prompt", "one prompt"], ["steer", "steer"], ["followUp", "follow up"], "unsubscribe", "child-dispose", "backend-dispose"]);
});

test("invalid identity and remote placement reject before module initialization", async () => {
	const factory = createLocalBackendChildSessionFactory(fallback, modulePath);
	const missing = launch();
	delete missing.runtime.runId;
	await assert.rejects(factory.create(missing), /requires native/);
	await assert.rejects(factory.create({ ...launch(), machine: {} as never }), /machine placement/);
	assert.deepEqual(state.events, []);
	await factory.dispose();
});

test("invalid module configuration fails closed", async () => {
	for (const value of ["", "relative.mjs", "/nonexistent/native-backend.mjs"]) {
		const factory = createLocalBackendChildSessionFactory(fallback, value);
		await assert.rejects(factory.create(launch()));
	}
	const invalid = createLocalBackendChildSessionFactory(fallback, fileURLToPath(new URL("./support/invalid-local-backend.mjs", import.meta.url)));
	await assert.rejects(invalid.create(launch()), /must implement version 1/);
});

test("shutdown waits for in-flight creation, marks attached child stopped, then closes exactly once", async () => {
	let release!: () => void;
	state.gate = new Promise<void>((resolve) => { release = resolve; });
	const factory = createLocalBackendChildSessionFactory(fallback, modulePath);
	const creating = factory.create(launch());
	await new Promise((resolve) => setImmediate(resolve));
	const shutdown = factory.dispose();
	await assert.rejects(factory.create(launch()), /shutting down/);
	assert.equal(state.events.includes("backend-dispose"), false);
	release();
	const child = await creating;
	await shutdown;
	assert.equal(child.shutDown, true);
	assert.deepEqual(state.events, ["backend-created", "preflight", "create", "abort", "child-dispose", "backend-dispose"]);
	assert.equal(factory.dispose(), shutdown);
});

test("cleanup failure remains visible and does not release backend ownership", async () => {
	state.failDispose = true;
	const factory = createLocalBackendChildSessionFactory(fallback, modulePath);
	await factory.create(launch());
	await assert.rejects(factory.dispose(), /owned children are retained/);
	assert.equal(state.events.includes("backend-dispose"), false);
});

test("detached child retains backend and is neither aborted nor disposed by owner shutdown", async () => {
	const factory = createLocalBackendChildSessionFactory(fallback, modulePath);
	const child = await factory.create(launch());
	child.detached = true;
	await factory.dispose();
	assert.deepEqual(state.events, ["backend-created", "preflight", "create"]);
	assert.equal(child.shutDown, undefined);
	await child.dispose();
	assert.equal(state.events.at(-1), "backend-dispose");
	assert.equal(state.events.filter((event) => event === "backend-dispose").length, 1);
});
