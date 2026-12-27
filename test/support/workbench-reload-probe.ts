import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const logPath = process.env.PI_WORKBENCH_RELOAD_LOG;

function log(value: unknown) {
	if (!logPath) return;
	appendFileSync(logPath, JSON.stringify(value) + "\n", { mode: 0o600 });
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (event, ctx) => {
		log({
			type: "session_start",
			reason: event.reason,
			sessionId: ctx.sessionManager.getSessionId(),
			backend: process.env.PI_SUBAGENT_LOCAL_BACKEND_MODULE ?? null,
			commands: pi.getCommands().map((command) => command.name),
			tools: pi.getActiveTools(),
		});
	});
}
