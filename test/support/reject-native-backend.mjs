import { appendFileSync } from "node:fs";
export default () => ({
	version: 1,
	async preflight({ invocation, launch }) {
		appendFileSync(process.env.PI_LOCAL_BACKEND_PROBE_LOG, JSON.stringify({
			invocation, model: launch.model, tools: launch.tools, excludeTools: launch.excludeTools,
			hooks: launch.hooks.map(({ name }) => name),
			hasParentProviders: Boolean(launch.parentProviderRegistry),
			hasSystemPolicy: Boolean(launch.systemPrompt || launch.appendSystemPrompt),
			requiredTools: launch.runtime.requiredTools,
			fanoutChild: launch.runtime.fanoutChild,
		}) + "\n");
		throw new Error("NATIVE_BACKEND_PREFLIGHT_SENTINEL: interactive transport not implemented");
	},
	async create() { throw new Error("PROBE_BUG: preflight must prevent create"); },
	async dispose() {},
});
