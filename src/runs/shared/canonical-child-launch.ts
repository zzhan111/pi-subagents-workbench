import type { ChildSessionLaunch, ChildSessionExtensionError } from "./child-session.ts";
import type { ChildRuntimeConfig } from "./child-runtime-config.ts";
import { createCapturedChildHooks, type ChildCaptureRecord } from "./child-hooks.ts";

export const CHILD_HOOK_REVISION = "canonical-child-hooks-1";
type RuntimeData = Omit<ChildRuntimeConfig, "toolDiagnostic" | "runtimeAcknowledgements" | "watchdogStatus" | "runtimeState" | "holdFinalDrain" | "hasPendingSupervisorRequest" | "structuredOutput"> & {
	structuredOutput?: Omit<NonNullable<ChildRuntimeConfig["structuredOutput"]>, "capture">;
};
export interface CanonicalChildDescriptor {
	revision: typeof CHILD_HOOK_REVISION;
	session: Omit<ChildSessionLaunch, "hooks" | "runtime" | "parentProviderRegistry" | "onExtensionError">;
	runtime: RuntimeData;
	runner: boolean;
}
export type OwnerRecord = ChildCaptureRecord | { kind: "structured"; value: unknown; acceptanceReport?: unknown } | { kind: "watchdog"; value: Parameters<NonNullable<ChildRuntimeConfig["watchdogStatus"]>>[0] } | { kind: "extension-error"; value: ChildSessionExtensionError };
export function materializeCanonicalChild(descriptor: CanonicalChildDescriptor, send: (record: OwnerRecord) => void) {
	if (descriptor.revision !== CHILD_HOOK_REVISION) throw new Error("Unsupported generated child-hook revision.");
	const { structuredOutput, ...runtimeData } = descriptor.runtime;
	const runtime: ChildRuntimeConfig = {
		...runtimeData,
		watchdogStatus: (value) => send({ kind: "watchdog", value }),
		...(structuredOutput ? { structuredOutput: { ...structuredOutput, capture: (value: unknown, acceptanceReport: unknown) => send({ kind: "structured", value, acceptanceReport }) } } : {}),
	};
	const captured = createCapturedChildHooks(runtime, descriptor.runner, send);
	return {
		launch: { ...descriptor.session, runtime, hooks: captured.hooks, onExtensionError: (value: ChildSessionExtensionError) => send({ kind: "extension-error", value: { ...value, error: value.error instanceof Error ? value.error.message : String(value.error) } }) },
		captured,
	};
}
