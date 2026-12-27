import { appendFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const task = "Read review-input.js and review its discount calculation. Explain the defect, give the correct expression, and compute the correct result for subtotal 100 and discountPercent 20. This is read-only. Do not edit files or spawn children. Preserve your required role workflow. Use contact_supervisor once with reason progress_update and a short finding. Keep the final finding concise.";
export default function (pi: ExtensionAPI) {
	pi.registerCommand("native-matrix", {
		description: "Run explicitly authorized bounded original-role native review tasks.",
		async handler(stage, ctx) {
			writeFileSync(process.env.PI_NATIVE_MATRIX_STAGE!, stage);
			if (stage === "startup") return;
			const request = (agent: string) => new Promise<unknown>((resolve, reject) => {
				const requestId = randomUUID();
				const timeout = setTimeout(() => { off?.(); reject(new Error(`Matrix ${stage} timed out.`)); }, 180000);
				const off = pi.events.on("prompt-template:subagent:response", (value: unknown) => {
					if ((value as { requestId?: string }).requestId !== requestId) return;
					clearTimeout(timeout); off?.(); resolve(value);
				});
				pi.events.emit("prompt-template:subagent:request", { requestId, ownerRunId: "native-dynamic-matrix", nodeId: requestId, agent, task, context: "fresh", cwd: ctx.cwd, model: "openai-codex/gpt-6.1-sol", timeoutMs: 150000, artifacts: true, result: { kind: "text" } });
			});
			let responses: unknown[];
			if (stage === "async") {
				const requestId = randomUUID();
				const result = await new Promise<unknown>((resolve) => {
					const off = pi.events.on("subagent:slash:response", (value: unknown) => {
						if ((value as { requestId?: string }).requestId !== requestId) return;
						off?.(); resolve(value);
					});
					pi.events.emit("subagent:slash:request", { requestId, ctx, params: {
						workflowScript: `const pair = await runs.all([{ key: "first", agent: "poteto-agent", task: ${JSON.stringify(task)} }, { key: "second", agent: "poteto-agent", task: ${JSON.stringify(task)} }]); const review = await runs.run("review", { agent: "reviewer", task: ${JSON.stringify(task)} }); return { pair, review };`,
						model: "openai-codex/gpt-6.1-sol", context: "fresh", async: true, cwd: ctx.cwd, timeoutMs: 240000, artifacts: true,
					} });
				});
				responses = [result];
			} else responses = stage === "pair" ? await Promise.all([request("poteto-agent"), request("poteto-agent")]) : [await request(stage === "reviewer" ? "reviewer" : "poteto-agent")];
			appendFileSync(process.env.PI_NATIVE_MATRIX_RESPONSE!, JSON.stringify({ stage, parentSessionId: ctx.sessionManager.getSessionId(), responses }) + "\n");
		},
	});
}
