export const state = { events: [], inputs: [], deny: false, failDispose: false, gate: undefined };
export default function () {
	state.events.push("backend-created");
	return {
		version: 1,
		async preflight(input) {
			state.events.push("preflight");
			state.inputs.push(input);
			if (state.deny) throw new Error("Unsupported native launch contract");
		},
		async create({ invocation, launch }) {
			state.events.push("create");
			await state.gate;
			return {
				async prompt(text) { state.events.push(["prompt", text]); },
				async steer(text) { state.events.push(["steer", text]); },
				async followUp(text) { state.events.push(["followUp", text]); },
				async abort() { state.events.push("abort"); },
				async dispose() {
					state.events.push("child-dispose");
					if (state.failDispose) throw new Error("Pane ownership changed");
				},
				subscribe(listener) { listener({ type: "fixture" }); return () => state.events.push("unsubscribe"); },
				hasQueuedMessages() { return true; },
				messages: [{ role: "assistant", content: "sentinel" }],
				sessionId: invocation.instanceId,
				sessionFile: undefined,
				modelId: launch.model,
				placementSnapshot: { paneId: invocation.instanceId },
			};
		},
		async dispose() { state.events.push("backend-dispose"); },
	};
}
