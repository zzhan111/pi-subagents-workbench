import type { ChildSessionFactory } from "../src/runs/shared/child-session.ts";
import type { LocalChildHostContext } from "../src/runs/shared/local-child-bridge.ts";
import type { LocalChildInvocation } from "../src/runs/shared/local-child-backend.ts";
import { materializeCanonicalChild, type CanonicalChildDescriptor } from "../src/runs/shared/canonical-child-launch.ts";
import { captureProviderContract, verifyProviderContract, type ProviderContract } from "./provider-contract.ts";

export interface NativeLaunchData { descriptor: CanonicalChildDescriptor; providers: ProviderContract }
export default async function productionSession(invocation: LocalChildInvocation, context: LocalChildHostContext, factory: ChildSessionFactory) {
	const data = context.data as NativeLaunchData;
	if (!data?.descriptor || data.descriptor.runtime.parentSessionId !== invocation.parentSessionId || data.descriptor.runtime.runId !== invocation.runId || data.descriptor.runtime.agent !== invocation.agent || data.descriptor.runtime.childIndex !== invocation.childIndex) throw new Error("Canonical host invocation identity mismatch.");
	const parentProviderRegistry = await verifyProviderContract(data.providers);
	const { launch, captured } = materializeCanonicalChild(data.descriptor, context.capture);
	const child = await factory.create({ ...launch, parentProviderRegistry });
	const settle = child.settle?.bind(child);
	child.settle = async () => {
		await settle?.();
		const deadline = Date.now() + 30000;
		while (captured.finalDrainHeld() || captured.hasPendingSupervisorRequest()) {
			if (Date.now() >= deadline) throw new Error("Native child drain/supervisor settlement timed out.");
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		if (child.hasQueuedMessages?.()) throw new Error("Native child has unconsumed accepted input.");
		await context.flushCaptures();
	};
	if (data.descriptor.runner) {
		const dispose = child.dispose.bind(child);
		let disposal: Promise<void> | undefined;
		child.dispose = () => disposal ??= (async () => {
			await dispose();
			const services = captured.completionIntentContext();
			if (!services?.model) throw new Error("Native runner did not capture completion model services.");
			const providers = await captureProviderContract(services.modelRegistry, `${services.model.provider}/${services.model.id}`, "completion");
			context.capture({ kind: "completion-services", sessionId: services.sessionId, providers });
			await context.flushCaptures();
		})();
	}
	await context.flushCaptures();
	return child;
}
