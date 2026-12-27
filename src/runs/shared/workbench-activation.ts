import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { LOCAL_CHILD_BACKEND_MODULE_ENV } from "./local-child-backend.ts";

const execFileAsync = promisify(execFile);
type HerdrProbe = (bin: string, args: string[], options: { encoding: "utf8"; timeout: number }) => Promise<string>;

/** Pinned SDK interactive-mode source digest required by native-host/sdk-interactive-fork.mjs. */
/** The one Pi SDK release the native host is pinned to. The interactive-mode fork and provider reconstruction are checked against it. */
export const NATIVE_SDK_VERSION = "1.12.0";
export const REQUIRED_INTERACTIVE_SDK_SHA256 = "98b4ecfe760702d879d1ad496683002857031fcdb25e5dcbf26d5212828b0b51";

export type WorkbenchActivationState = "disabled" | "activating" | "enabled";

export interface WorkbenchActivationPlan {
	readonly packageRoot: string;
	readonly backendModule: string;
	readonly sdkPackageRoot: string;
	readonly interactiveModule: string;
	readonly interactiveSha256: string;
	readonly herdr: {
		readonly env: string;
		readonly paneId: string;
		readonly tabId: string;
		readonly workspaceId: string;
		readonly bin: string;
	};
}

function requireAbsoluteFile(path: string, label: string): string {
	const resolved = resolve(path);
	if (!existsSync(resolved)) throw new Error(`${label} is missing: ${resolved}`);
	accessSync(resolved, constants.R_OK);
	return realpathSync(resolved);
}

function requireEnv(name: string): string {
	const value = process.env[name]?.trim();
	if (!value) throw new Error(`${name} is required for native workbench activation.`);
	return value;
}

export function resolvePackageRoot(fromUrl = import.meta.url): string {
	return realpathSync(resolve(dirname(fileURLToPath(fromUrl)), "../../.."));
}

export function resolveNativeBackendModule(packageRoot: string): string {
	return requireAbsoluteFile(join(packageRoot, "native-host", "backend.ts"), "Native backend module");
}

export function resolvePinnedSdkInteractive(packageRoot: string): { sdkPackageRoot: string; interactiveModule: string; sha256: string } {
	const sdkPackageJson = requireAbsoluteFile(
		join(packageRoot, "native-host", "node_modules", "@earendil-works", "pi-coding-agent", "package.json"),
		"Pinned SDK package.json",
	);
	const sdkPackageRoot = dirname(sdkPackageJson);
	const packageJson = JSON.parse(readFileSync(sdkPackageJson, "utf8")) as { name?: string; version?: string };
	if (packageJson.name !== "@earendil-works/pi-coding-agent" || packageJson.version !== NATIVE_SDK_VERSION) {
		throw new Error(`Native workbench requires @earendil-works/pi-coding-agent@${NATIVE_SDK_VERSION}; found ${packageJson.name}@${packageJson.version}.`);
	}
	const interactiveModule = requireAbsoluteFile(join(sdkPackageRoot, "dist", "modes", "interactive", "interactive-mode.js"), "Pinned SDK interactive module");
	const sha256 = createHash("sha256").update(readFileSync(interactiveModule)).digest("hex");
	if (sha256 !== REQUIRED_INTERACTIVE_SDK_SHA256) {
		throw new Error(`Unsupported SDK interactive source revision: ${sha256}`);
	}
	return { sdkPackageRoot, interactiveModule, sha256 };
}

export async function validateHerdrOrchestratorIdentities(options: {
	exec?: HerdrProbe;
} = {}): Promise<WorkbenchActivationPlan["herdr"]> {
	const run: HerdrProbe = options.exec ?? (async (bin, args, options) => (await execFileAsync(bin, args, options)).stdout);
	const env = requireEnv("HERDR_ENV");
	if (env !== "1") throw new Error("HERDR_ENV must be 1 for native workbench activation.");
	const paneId = requireEnv("HERDR_PANE_ID");
	const tabId = requireEnv("HERDR_TAB_ID");
	const workspaceId = requireEnv("HERDR_WORKSPACE_ID");
	const bin = process.env.HERDR_BIN_PATH?.trim() || "herdr";
	let reply: { result?: { pane?: { pane_id?: string; tab_id?: string; workspace_id?: string } }; error?: unknown };
	try {
		reply = JSON.parse(await run(bin, ["pane", "get", paneId], { encoding: "utf8", timeout: 10000 }));
	} catch (error) {
		throw new Error(`Herdr orchestrator probe failed: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (reply.error) throw new Error(`Herdr orchestrator probe failed: ${JSON.stringify(reply.error)}`);
	const pane = reply.result?.pane;
	if (!pane || pane.pane_id !== paneId || pane.tab_id !== tabId || pane.workspace_id !== workspaceId) {
		throw new Error("Herdr orchestrator pane/tab/workspace identities do not match the current process environment.");
	}
	return { env, paneId, tabId, workspaceId, bin };
}

/** Build and validate the session-local activation plan. Fail closed; no execution-mode fallback. */
export async function buildWorkbenchActivationPlan(packageRoot = resolvePackageRoot(), options: {
	exec?: HerdrProbe;
	hostVersion?: string;
} = {}): Promise<WorkbenchActivationPlan> {
	if (options.hostVersion !== NATIVE_SDK_VERSION) throw new Error(`Native workbench requires current host SDK ${NATIVE_SDK_VERSION}; found ${options.hostVersion ?? "unknown"}.`);
	const root = realpathSync(resolve(packageRoot));
	const backendModule = resolveNativeBackendModule(root);
	const sdk = resolvePinnedSdkInteractive(root);
	const herdr = await validateHerdrOrchestratorIdentities({ exec: options.exec });
	return Object.freeze({
		packageRoot: root,
		backendModule,
		sdkPackageRoot: sdk.sdkPackageRoot,
		interactiveModule: sdk.interactiveModule,
		interactiveSha256: sdk.sha256,
		herdr,
	});
}

interface WorkbenchActivationOwner {
	sessionId: string;
	backendModule: string;
	previousBackend: string | undefined;
	previousDirectory: string | undefined;
	confirmed: boolean;
}

const ownerKey = Symbol.for("pi-subagents/workbench-activation");
const shared = globalThis as typeof globalThis & { [ownerKey]?: WorkbenchActivationOwner };

export function currentWorkbenchActivationState(): WorkbenchActivationState {
	const owner = shared[ownerKey];
	if (owner && !owner.confirmed) return "activating";
	const configured = process.env[LOCAL_CHILD_BACKEND_MODULE_ENV]?.trim();
	if (!configured) return "disabled";
	try {
		const expected = resolveNativeBackendModule(resolvePackageRoot());
		return realpathSync(resolve(configured)) === expected ? "enabled" : "disabled";
	} catch {
		return "disabled";
	}
}

export function confirmWorkbenchActivation(sessionId: string): void {
	const owner = shared[ownerKey];
	if (owner?.sessionId === sessionId && process.env[LOCAL_CHILD_BACKEND_MODULE_ENV] === owner.backendModule) owner.confirmed = true;
}

export function releaseWorkbenchActivation(): void {
	const owner = shared[ownerKey];
	if (!owner) return;
	for (const [name, value] of [
		[LOCAL_CHILD_BACKEND_MODULE_ENV, owner.previousBackend],
		["PI_NATIVE_WORKBENCH_DIR", owner.previousDirectory],
	] as const) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	delete shared[ownerKey];
}

/** Attach and confirm in place; never replace or abort the running parent runtime. */
export async function applyWorkbenchActivationPlan(plan: WorkbenchActivationPlan, sessionId: string, attach: () => Promise<void>): Promise<void> {
	if (shared[ownerKey]) throw new Error("Workbench activation already has a session owner.");
	const owner: WorkbenchActivationOwner = {
		sessionId, backendModule: plan.backendModule,
		previousBackend: process.env[LOCAL_CHILD_BACKEND_MODULE_ENV],
		previousDirectory: process.env.PI_NATIVE_WORKBENCH_DIR,
		confirmed: false,
	};
	shared[ownerKey] = owner;
	process.env[LOCAL_CHILD_BACKEND_MODULE_ENV] = plan.backendModule;
	delete process.env.PI_NATIVE_WORKBENCH_DIR;
	try {
		await attach();
		if (!owner.confirmed) throw new Error("Workbench attachment did not confirm native activation; previous environment restored. Retry /workbench.");
	} catch (error) {
		releaseWorkbenchActivation();
		throw error;
	}
}
