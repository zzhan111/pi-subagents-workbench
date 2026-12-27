import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.registerCommand("cursor-check", {
		description: "Execute an explicitly authorized Cursor matrix request through the public subagent bridge.",
		async handler(input, ctx) {
			const { requestId, params } = JSON.parse(input);
			const response = await new Promise<unknown>((resolve, reject) => {
				const timer = setTimeout(() => { off?.(); reject(new Error("Cursor matrix bridge response timed out.")); }, 240000);
				const off = pi.events.on("subagent:slash:response", (value: unknown) => {
					if ((value as { requestId?: string }).requestId !== requestId) return;
					clearTimeout(timer); off?.(); resolve(value);
				});
				pi.events.emit("subagent:slash:request", { requestId, params, ctx });
			});
			appendFileSync(process.env.PI_CURSOR_MATRIX_RESPONSES!, JSON.stringify({ requestId, response }) + "\n");
		},
	});
}
