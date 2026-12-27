import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.registerCommand("native-production-sentinel", {
		description: "Run one tiny original-role task through the production native backend.",
		async handler(_args, ctx) {
			const requestId = randomUUID();
			const response = await new Promise<unknown>((resolve, reject) => {
				const timeout = setTimeout(() => { unsubscribe?.(); reject(new Error("Production sentinel timed out.")); }, 180000);
				const unsubscribe = pi.events.on("prompt-template:subagent:response", (value: unknown) => {
					if ((value as { requestId?: string }).requestId !== requestId) return;
					clearTimeout(timeout); unsubscribe?.(); resolve(value);
				});
				pi.events.emit("prompt-template:subagent:request", {
					requestId, ownerRunId: "native-production-sentinel", nodeId: requestId,
					agent: "poteto-agent", task: "This is a read-only native execution sentinel. Read your required role skill. Use contact_supervisor once with reason progress_update and message NATIVE_PRODUCTION_SENTINEL. Do not spawn children, edit files, or perform other work. Return NATIVE_PRODUCTION_SENTINEL.",
					context: "fresh", cwd: ctx.cwd, model: "openai-codex/gpt-6.1-sol", timeoutMs: 150000,
					artifacts: true, result: { kind: "text" },
				});
			});
			appendFileSync(process.env.PI_NATIVE_SENTINEL_RESPONSE!, JSON.stringify({ parentSessionId: ctx.sessionManager.getSessionId(), response }) + "\n");
		},
	});
}
