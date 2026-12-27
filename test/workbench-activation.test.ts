import assert from "node:assert/strict";
import * as children from "../src/runs/shared/child-session.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
	applyWorkbenchActivationPlan,
	buildWorkbenchActivationPlan,
	currentWorkbenchActivationState,
	confirmWorkbenchActivation,
	releaseWorkbenchActivation,
	REQUIRED_INTERACTIVE_SDK_SHA256,
	resolveNativeBackendModule,
	resolvePackageRoot,
	resolvePinnedSdkInteractive,
} from "../src/runs/shared/workbench-activation.ts";
import { LOCAL_CHILD_BACKEND_MODULE_ENV } from "../src/runs/shared/local-child-backend.ts";
import { childSessionFactory, disposeChildSessions, setChildSessionFactory } from "../src/runs/shared/child-session.ts";

const root = resolvePackageRoot(pathToFileURL(join(import.meta.dirname, "../src/runs/shared/workbench-activation.ts")).href);

test("package root and pinned SDK identity resolve from the prepared tree", () => {
	assert.equal(root, resolve(import.meta.dirname, ".."));
	const backend = resolveNativeBackendModule(root);
	assert.match(backend, /native-host\/backend\.ts$/u);
	const sdk = resolvePinnedSdkInteractive(root);
	assert.equal(sdk.sha256, REQUIRED_INTERACTIVE_SDK_SHA256);
});

test("activation rejects an unsupported SDK and tampered interactive source", () => {
	const fakeRoot = mkdtempSync(join(tmpdir(), "workbench-sdk-"));
	const sdk = join(fakeRoot, "native-host/node_modules/@earendil-works/pi-coding-agent");
	try {
		mkdirSync(join(sdk, "dist/modes/interactive"), { recursive: true });
		writeFileSync(join(sdk, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.3.0" }));
		assert.throws(() => resolvePinnedSdkInteractive(fakeRoot), /requires @earendil-works\/pi-coding-agent@1\.12\.0/);
		writeFileSync(join(sdk, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.12.0" }));
		writeFileSync(join(sdk, "dist/modes/interactive/interactive-mode.js"), "tampered");
		assert.throws(() => resolvePinnedSdkInteractive(fakeRoot), /Unsupported SDK interactive source revision/);
	} finally {
		rmSync(fakeRoot, { recursive: true, force: true });
	}
});

test("activation plan validates Herdr identities through an injected probe", async () => {
	const saved = {
		env: process.env.HERDR_ENV,
		pane: process.env.HERDR_PANE_ID,
		tab: process.env.HERDR_TAB_ID,
		workspace: process.env.HERDR_WORKSPACE_ID,
		module: process.env[LOCAL_CHILD_BACKEND_MODULE_ENV],
	};
	try {
		delete process.env[LOCAL_CHILD_BACKEND_MODULE_ENV];
		process.env.HERDR_ENV = "1";
		process.env.HERDR_PANE_ID = "pane-a";
		process.env.HERDR_TAB_ID = "tab-a";
		process.env.HERDR_WORKSPACE_ID = "ws-a";
		let ticks = 0;
		const timer = setInterval(() => ticks++, 5);
		const plan = await buildWorkbenchActivationPlan(root, { hostVersion: "1.12.0",
			exec: async (_bin, args) => {
				assert.deepEqual(args, ["pane", "get", "pane-a"]);
				await new Promise(resolve => setTimeout(resolve, 40));
				return JSON.stringify({ result: { pane: { pane_id: "pane-a", tab_id: "tab-a", workspace_id: "ws-a" } } });
			},
		});
		clearInterval(timer);
		assert.ok(ticks > 0, "Herdr validation yields to streaming and tool work");
		assert.equal(plan.backendModule, resolveNativeBackendModule(root));
		assert.equal(plan.herdr.paneId, "pane-a");
		assert.equal(currentWorkbenchActivationState(), "disabled");
		await applyWorkbenchActivationPlan(plan, "session-a", async () => {
			assert.equal(currentWorkbenchActivationState(), "activating");
			confirmWorkbenchActivation("session-a");
		});
		assert.equal(currentWorkbenchActivationState(), "enabled");
		assert.equal(process.env[LOCAL_CHILD_BACKEND_MODULE_ENV], plan.backendModule);
		releaseWorkbenchActivation();
		assert.equal(currentWorkbenchActivationState(), "disabled");
	} finally {
		releaseWorkbenchActivation();
		for (const [name, value] of [
			["HERDR_ENV", saved.env],
			["HERDR_PANE_ID", saved.pane],
			["HERDR_TAB_ID", saved.tab],
			["HERDR_WORKSPACE_ID", saved.workspace],
			[LOCAL_CHILD_BACKEND_MODULE_ENV, saved.module],
		] as const) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
});

test("activation refuses mismatched Herdr identities and missing env", async () => {
	const saved = {
		env: process.env.HERDR_ENV,
		pane: process.env.HERDR_PANE_ID,
		tab: process.env.HERDR_TAB_ID,
		workspace: process.env.HERDR_WORKSPACE_ID,
	};
	try {
		delete process.env.HERDR_ENV;
		await assert.rejects(buildWorkbenchActivationPlan(root, { hostVersion: "1.12.0", exec: async () => "{}" }), /HERDR_ENV/);
		process.env.HERDR_ENV = "1";
		process.env.HERDR_PANE_ID = "pane-a";
		process.env.HERDR_TAB_ID = "tab-a";
		process.env.HERDR_WORKSPACE_ID = "ws-a";
		await assert.rejects(buildWorkbenchActivationPlan(root, { hostVersion: "1.12.0",
			exec: async () => JSON.stringify({ result: { pane: { pane_id: "pane-a", tab_id: "other", workspace_id: "ws-a" } } }),
		}), /identities do not match/);
	} finally {
		for (const [name, value] of Object.entries(saved)) {
			const envName = name === "env" ? "HERDR_ENV" : name === "pane" ? "HERDR_PANE_ID" : name === "tab" ? "HERDR_TAB_ID" : "HERDR_WORKSPACE_ID";
			if (value === undefined) delete process.env[envName];
			else process.env[envName] = value;
		}
	}
});

test("hot switching retains the old generation without aborting pending child creation", async () => {
	let finish!: () => void;
	const pending = new Promise<void>(resolve => { finish = resolve; });
	let disposed = 0;
	const old = { create: async () => { await pending; return { sessionId: "old-child" } as children.ChildSession; }, dispose: async () => { disposed++; } };
	setChildSessionFactory(old);
	try {
		const opening = childSessionFactory().create({} as children.ChildSessionLaunch);
		assert.equal(typeof children.rotateChildSessionFactory, "function");
		children.rotateChildSessionFactory();
		assert.notEqual(childSessionFactory(), old);
		assert.equal(disposed, 0, "old child is not aborted by activation");
		finish();
		assert.equal((await opening).sessionId, "old-child");
		await disposeChildSessions();
		assert.equal(disposed, 1, "retired generation is cleaned on parent shutdown");
	} finally { finish(); setChildSessionFactory(undefined); }
});

test("disposeChildSessions clears the process-wide factory so a later backend env is snapshotted", async () => {
	const saved = process.env[LOCAL_CHILD_BACKEND_MODULE_ENV];
	try {
		delete process.env[LOCAL_CHILD_BACKEND_MODULE_ENV];
		setChildSessionFactory(undefined);
		const before = childSessionFactory();
		assert.equal(childSessionFactory(), before);
		await disposeChildSessions();
		const after = childSessionFactory();
		assert.notEqual(after, before);
		await disposeChildSessions();
		assert.notEqual(childSessionFactory(), after);
	} finally {
		setChildSessionFactory(undefined);
		if (saved === undefined) delete process.env[LOCAL_CHILD_BACKEND_MODULE_ENV];
		else process.env[LOCAL_CHILD_BACKEND_MODULE_ENV] = saved;
	}
});


test("Pi 1.5 host activates with a verified child SDK and matching Herdr identities", async () => {
	const names = ["HERDR_ENV", "HERDR_PANE_ID", "HERDR_TAB_ID", "HERDR_WORKSPACE_ID"] as const;
	const saved = names.map(name => process.env[name]);
	try {
		process.env.HERDR_ENV = "1";
		process.env.HERDR_PANE_ID = "pane-a";
		process.env.HERDR_TAB_ID = "tab-a";
		process.env.HERDR_WORKSPACE_ID = "ws-a";
		const plan = await buildWorkbenchActivationPlan(root, {
			hostVersion: "1.12.0",
			exec: async () => JSON.stringify({ result: { pane: { pane_id: "pane-a", tab_id: "tab-a", workspace_id: "ws-a" } } }),
		});
		assert.equal(plan.backendModule, resolveNativeBackendModule(root));
		assert.equal(plan.herdr.paneId, "pane-a");
		assert.equal(plan.interactiveSha256, REQUIRED_INTERACTIVE_SDK_SHA256);
	} finally {
		for (const [index, name] of names.entries()) {
			if (saved[index] === undefined) delete process.env[name];
			else process.env[name] = saved[index];
		}
	}
});

test("current host SDK must be supported independently of the bundled child SDK", async () => {
	await assert.rejects(buildWorkbenchActivationPlan(root, { hostVersion: "1.4.0" }), /current host SDK 1.12.0; found 1.4.0/);
	await assert.rejects(buildWorkbenchActivationPlan(root, { hostVersion: "1.3.0" }), /current host SDK 1.12.0/);
	await assert.rejects(buildWorkbenchActivationPlan(root), /current host SDK 1.12.0/);
});

test("unconfirmed and failed reload restore environment and permit retry", async () => {
	const savedBackend = process.env[LOCAL_CHILD_BACKEND_MODULE_ENV];
	const savedDirectory = process.env.PI_NATIVE_WORKBENCH_DIR;
	try {
		process.env[LOCAL_CHILD_BACKEND_MODULE_ENV] = "previous-backend";
		process.env.PI_NATIVE_WORKBENCH_DIR = "previous-directory";
		const plan = { backendModule: resolveNativeBackendModule(root) } as Awaited<ReturnType<typeof buildWorkbenchActivationPlan>>;
		await assert.rejects(applyWorkbenchActivationPlan(plan, "session-a", async () => {}), /did not confirm/);
		assert.equal(process.env[LOCAL_CHILD_BACKEND_MODULE_ENV], "previous-backend");
		assert.equal(process.env.PI_NATIVE_WORKBENCH_DIR, "previous-directory");
		await assert.rejects(applyWorkbenchActivationPlan(plan, "session-a", async () => { throw new Error("reload failed"); }), /reload failed/);
		assert.equal(process.env[LOCAL_CHILD_BACKEND_MODULE_ENV], "previous-backend");
		await applyWorkbenchActivationPlan(plan, "session-a", async () => {
			assert.equal(process.env.PI_NATIVE_WORKBENCH_DIR, undefined);
			confirmWorkbenchActivation("session-a");
		});
		releaseWorkbenchActivation();
		assert.equal(process.env[LOCAL_CHILD_BACKEND_MODULE_ENV], "previous-backend");
		assert.equal(process.env.PI_NATIVE_WORKBENCH_DIR, "previous-directory");
	} finally {
		releaseWorkbenchActivation();
		if (savedBackend === undefined) delete process.env[LOCAL_CHILD_BACKEND_MODULE_ENV];
		else process.env[LOCAL_CHILD_BACKEND_MODULE_ENV] = savedBackend;
		if (savedDirectory === undefined) delete process.env.PI_NATIVE_WORKBENCH_DIR;
		else process.env.PI_NATIVE_WORKBENCH_DIR = savedDirectory;
	}
});

test("failed disposal retains factory ownership until cleanup succeeds", async () => {
	let fail = true;
	const factory = {
		async create(): Promise<never> { throw new Error("not called"); },
		async dispose() { if (fail) throw new Error("cleanup failed"); },
	};
	try {
		setChildSessionFactory(factory);
		await assert.rejects(disposeChildSessions(), /cleanup failed/);
		assert.equal(childSessionFactory(), factory);
		fail = false;
		await disposeChildSessions();
		assert.notEqual(childSessionFactory(), factory);
	} finally { setChildSessionFactory(undefined); }
});
