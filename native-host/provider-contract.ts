import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import * as sdk from "@earendil-works/pi-coding-agent";
import type { ParentProviderRegistry } from "../src/runs/shared/child-session.ts";
import { splitKnownThinkingSuffix } from "../src/shared/model-info.ts";
import { nativeHarnessRoute, nativeSdkModelRef } from "./model-routes.ts";
import { NATIVE_SDK_VERSION } from "../src/runs/shared/workbench-activation.ts";

export function dataOnly(value: unknown): unknown {
	if (value === undefined || value === null || ["string", "boolean"].includes(typeof value)) return value;
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value !== "object" || value === null || ![Object.prototype, Array.prototype].includes(Object.getPrototypeOf(value))) throw new Error("Native reconstruction does not support executable/custom-prototype values.");
	const out: Record<string, unknown> | unknown[] = Array.isArray(value) ? [] : {};
	for (const key of Reflect.ownKeys(value)) {
		if (key === "length" && Array.isArray(value)) continue;
		const field = Object.getOwnPropertyDescriptor(value, key)!;
		if (typeof key !== "string" || !("value" in field) || !field.enumerable) throw new Error("Native reconstruction requires enumerable data fields.");
		Object.defineProperty(out, key, { value: dataOnly(field.value), enumerable: true, configurable: true, writable: true });
	}
	return out;
}
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
async function files() {
	const root = sdk.getAgentDir();
	const result: Record<string, string | null> = {};
	for (const name of ["models.json", "auth.json", "models-store.json"]) {
		try { result[name] = createHash("sha256").update(await readFile(join(root, name))).digest("hex"); }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; result[name] = null; }
	}
	return result;
}
export interface ProviderContract {
	sdkVersion: string;
	modelRef: string;
	configs: Array<[string, unknown]>;
	unportedProviders?: string[];
	model: unknown;
	authDigest: string;
	authStatus: unknown;
	files: Record<string, string | null>;
	environment: Record<string, string>;
}
/** Base provider/id with thinking suffix stripped. Pi-model refs must pass SDK admission. */
export function nativeModelRef(modelRef: string): string {
	const { baseModel } = splitKnownThinkingSuffix(modelRef);
	const ref = /^([^/\s]+\/[^:\s]+)$/u.exec(baseModel)?.[1];
	if (!ref) throw new Error(`Invalid native model ref '${modelRef}'.`);
	// External harness refs are resolved for contract capture before backend refuses them.
	// Pi-model refs must be hosted by the native SDK host (see model-routes.ts).
	return nativeHarnessRoute(ref).launch === "pi-model" ? nativeSdkModelRef(ref) : ref;
}
/** Derive harness family from the single routing table; "sdk" means pi-model admission. */
export function nativeModelRoute(modelRef: string): "sdk" | "codex-cli" | "cursor-cli" | "deepseek-dsh" {
	const route = nativeHarnessRoute(modelRef);
	if (route.launch === "pi-model") return "sdk";
	return route.harness;
}
export function nativeModel(registry: sdk.ModelRegistry, modelRef: string) {
	const ref = nativeModelRef(modelRef);
	const slash = ref.indexOf("/");
	const provider = ref.slice(0, slash);
	const id = ref.slice(slash + 1);
	const model = registry.find(provider, id);
	if (!model) throw new Error(`Native model '${ref}' is not registered.`);
	return model;
}
export async function captureProviderContract(source: ParentProviderRegistry | undefined, modelRef: string, purpose: "launch" | "completion" = "launch"): Promise<ProviderContract> {
	if (!(source instanceof sdk.ModelRegistry)) throw new Error("Native backend requires the supported SDK ModelRegistry provider source.");
	if (sdk.VERSION !== NATIVE_SDK_VERSION) throw new Error(`Native backend supports SDK ${NATIVE_SDK_VERSION} only.`);
	const model = nativeModel(source, modelRef);
	const configs: Array<[string, unknown]> = [];
	const unported: string[] = [];
	for (const id of source.getRegisteredProviderIds()) {
		if (purpose === "completion" && id !== model.provider) continue;
		// Only the selected model's provider must survive transport; an unrelated provider with an
		// executable configuration is dropped instead of refusing every launch in that session.
		if (source.getRegisteredNativeProvider(id)) {
			if (id === model.provider) throw new Error(`Native provider '${id}' needs an explicit operation adapter before native launch.`);
			unported.push(id);
			continue;
		}
		const config = source.getRegisteredProviderConfig(id);
		if (!config) throw new Error(`Missing registered provider '${id}'.`);
		try { configs.push([id, dataOnly(config)]); }
		catch {
			if (id === model.provider) throw new Error(`Executable registered provider '${id}' needs an explicit operation adapter before native launch.`);
			unported.push(id);
		}
	}
	const authStatus = source.getProviderAuthStatus(model.provider);
	if (authStatus.source === "runtime") throw new Error("Runtime credential overrides need an explicit credential adapter.");
	const auth = await source.getApiKeyAndHeaders(model);
	if (!auth.ok) throw new Error("Native backend cannot verify the selected provider credentials.");
	return { sdkVersion: sdk.VERSION, modelRef: `${model.provider}/${model.id}`, configs, ...(unported.length ? { unportedProviders: unported.sort() } : {}), model: dataOnly(model), authDigest: digest(auth), authStatus: dataOnly(authStatus), files: await files(), environment: Object.fromEntries(Object.entries(process.env).filter(([key, value]) => value !== undefined && /^(HOME$|PI_|OPENAI|CODEX|DEEPSEEK|HTTP_PROXY$|HTTPS_PROXY$|ALL_PROXY$|NO_PROXY$|SSL_CERT|NODE_EXTRA_CA_CERTS$)/u.test(key))) as Record<string, string> };
}
export async function verifyProviderContract(contract: ProviderContract, inheritEnvironment = true): Promise<sdk.ModelRegistry> {
	if (contract.sdkVersion !== sdk.VERSION || sdk.VERSION !== NATIVE_SDK_VERSION) throw new Error("Native SDK provider implementation revision differs.");
	if (inheritEnvironment) {
		for (const key of Object.keys(process.env)) if (/^(PI_|OPENAI|CODEX|DEEPSEEK|HTTP_PROXY$|HTTPS_PROXY$|ALL_PROXY$|NO_PROXY$|SSL_CERT|NODE_EXTRA_CA_CERTS$)/u.test(key)) delete process.env[key];
		Object.assign(process.env, contract.environment, { PI_SUBAGENT_CHILD: "1", PI_ASYNC_NATIVE_RUNNER: "1" });
	} else {
		for (const [key, value] of Object.entries(contract.environment)) {
			if (/^(HOME$|OPENAI|CODEX|DEEPSEEK|HTTP_PROXY$|HTTPS_PROXY$|ALL_PROXY$|NO_PROXY$|SSL_CERT|NODE_EXTRA_CA_CERTS$)/u.test(key) && process.env[key] !== value) throw new Error(`Completion provider environment '${key}' differs.`);
		}
	}
	// Auth refresh can rotate tokens. Compare the resolved configuration rather than token-file timestamps.
	const actualFiles = await files();
	for (const name of ["models.json", "models-store.json"]) if (actualFiles[name] !== contract.files[name]) throw new Error(`Provider configuration '${name}' changed during launch.`);
	const runtime = await sdk.ModelRuntime.create();
	for (const [id, config] of contract.configs) runtime.registerProvider(id, dataOnly(config) as Parameters<typeof runtime.registerProvider>[1]);
	if (contract.configs.length) await runtime.refresh({ allowNetwork: false });
	const registry = new sdk.ModelRegistry(runtime);
	const model = nativeModel(registry, contract.modelRef);
	if (digest(model) !== digest(contract.model) || digest(registry.getProviderAuthStatus(model.provider)) !== digest(contract.authStatus) || digest(await registry.getApiKeyAndHeaders(model)) !== contract.authDigest) throw new Error("Native model/configuration/credential equivalence check failed.");
	return registry;
}
