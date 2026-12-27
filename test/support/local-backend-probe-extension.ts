import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.registerCommand("local-backend-probe", {
		description: "Exercise native delegation admission without executing a model.",
		async handler(_args, ctx) {
			for (const agent of ["poteto-agent", "poteto-agent", "reviewer"]) {
				const requestId = randomUUID();
				const response = await new Promise<unknown>((resolve, reject) => {
					const timeout = setTimeout(() => { unsubscribe?.(); reject(new Error("Native delegation response timed out")); }, 15000);
					const unsubscribe = pi.events.on("prompt-template:subagent:response", (value: unknown) => {
						if ((value as { requestId?: string }).requestId !== requestId) return;
						clearTimeout(timeout);
						unsubscribe?.();
						resolve(value);
					});
					pi.events.emit("prompt-template:subagent:request", {
						requestId, ownerRunId: "isolated-local-backend-probe", nodeId: requestId,
						agent, task: "Return only LOCAL_BACKEND_SENTINEL. Do not use tools.",
						context: "fresh", cwd: ctx.cwd, model: "openai-codex/gpt-6.1-sol", timeoutMs: 10000,
						artifacts: false, result: { kind: "text" },
					});
				});
				appendFileSync(process.env.PI_LOCAL_BACKEND_PROBE_RESPONSES!, JSON.stringify(response) + "\n");
			}
		},
	});
}
