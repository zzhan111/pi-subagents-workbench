import * as sdk from "@earendil-works/pi-coding-agent";
import { InteractiveMode } from "./sdk-interactive-fork.mjs";
import { nativeModelRef } from "./provider-contract.ts";
import { nativeHarnessRoute } from "./model-routes.ts";
import { createDefaultChildSessionFactory, type ChildSessionFactory } from "../src/runs/shared/child-session.ts";

/** One fixed invocation owns this process's terminal and SDK session. */
export function createInteractiveChildSessionFactory(requestShutdown: () => Promise<void> = async () => { throw new Error("No owner shutdown route."); }): ChildSessionFactory {
	if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Interactive child host requires its own TTY.");
	for (const name of ["AgentSessionRuntime", "InteractiveMode", "createAgentSession", "DefaultResourceLoader", "ModelRuntime"] as const) {
		if (typeof sdk[name] !== "function") throw new Error(`Pinned Pi SDK host capability unavailable: ${name}`);
	}
	let allocated = false;
	const factory = createDefaultChildSessionFactory({
		loadPiCodingAgent: async () => sdk,
		sessionHost: {
			extensionFactories: [{ name: "pi-subagents:fixed-interactive-host", factory(pi) {
				pi.on("session_before_switch", async () => ({ cancel: true }));
				pi.on("session_before_fork", async () => ({ cancel: true }));
			} }],
			async bind(session, services) {
				const runtime = new sdk.AgentSessionRuntime(session, services, async () => {
					throw new Error("A child invocation cannot replace its authoritative session.");
				});
				const interactive = new InteractiveMode(runtime, { onShutdown: requestShutdown });
				try {
					await interactive.init();
				} catch (error) {
					interactive.stop();
					throw error;
				}
				void interactive.run().catch((error: unknown) => {
					console.error(error);
					process.kill(process.pid, "SIGTERM");
				});
				let stopped = false;
				const stop = () => { if (!stopped) { stopped = true; interactive.stop(); } };
				return { stop, async closeInput() {
					const draining = interactive.closeInputAdmission();
					stop();
					await draining;
				} };
			},
		},
	});
	return {
		async create(launch) {
			if (allocated) throw new Error("Interactive child host admits exactly one invocation per process.");
			if (launch.machine) throw new Error("Interactive child host does not support remote placement.");
			const ref = nativeModelRef(launch.model ?? "");
			if (nativeHarnessRoute(ref).launch !== "pi-model") throw new Error(`Interactive child host admits pi-sdk models only; '${ref}' routes to ${nativeHarnessRoute(ref).harness}.`);
			allocated = true;
			return factory.create(launch);
		},
		dispose: () => factory.dispose(),
	};
}
