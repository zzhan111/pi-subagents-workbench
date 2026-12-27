import { appendFileSync } from "node:fs";
import { discoverAgents } from "../../src/agents/agents.ts";
import { buildInProcessChildLaunch, createReportedChildSessionInput } from "../../src/runs/shared/child-launch.ts";
import { createChildTranscriptWriter } from "../../src/shared/child-transcript.ts";
import type { LocalChildInvocation } from "../../src/runs/shared/local-child-backend.ts";

const log = (value: unknown) => appendFileSync(process.env.ACTUAL_HOST_PROOF_LOG!, JSON.stringify(value) + "\n");

export default async function materialize(invocation: LocalChildInvocation) {
	const role = discoverAgents(process.cwd(), "user").agents.find((agent) => agent.name === invocation.agent);
	if (!role) throw new Error("Unchanged installed role definition missing from isolated host.");
	const built = buildInProcessChildLaunch({
		cwd: process.cwd(), host: "runner", sessionEnabled: false,
		parentSessionId: invocation.parentSessionId, runId: invocation.runId, childIndex: invocation.childIndex,
		childAgentName: role.name, model: "openai/gpt-6.1-sol:high",
		systemPrompt: role.systemPrompt, systemPromptMode: role.systemPromptMode,
		inheritProjectContext: role.inheritProjectContext, inheritGlobalContext: role.inheritGlobalContext,
		inheritSkills: role.inheritSkills, tools: role.tools, excludeTools: role.excludeTools,
		extensions: role.extensions, subagentOnlyExtensions: role.subagentOnlyExtensions,
		allowNestedSubagents: role.tools?.includes("subagent"), maxSubagentDepth: 3,
	});
	const launch = createReportedChildSessionInput(built, createChildTranscriptWriter({ transcriptPath: `${process.env.ACTUAL_HOST_PROOF_LOG}.transcript.jsonl`, source: "foreground", runId: invocation.runId, agent: role.name, cwd: process.cwd() }));
	launch.hooks.push({ name: "actual-interactive-proof", factory(pi) {
		pi.on("session_start", (_event, ctx) => log({ type: "start", pid: process.pid, sessionId: ctx.sessionManager.getSessionId(), hasUI: ctx.hasUI, tools: pi.getActiveTools(), prompt: ctx.getSystemPrompt() }));
		pi.on("agent_start", () => log({ type: "unexpected-agent-start" }));
		pi.on("before_provider_request", () => log({ type: "unexpected-provider-request" }));
		pi.on("session_shutdown", () => log({ type: "shutdown", captures: { acknowledged: built.capture.runtimeAcknowledgedExtensions(), held: built.capture.finalDrainHeld(), diagnostic: built.capture.toolDiagnostic() } }));
		pi.registerCommand("actual-host-proof", { description: "Record actual interactive session identity without model execution.", async handler(args, ctx) {
			log({ type: "command", args, sessionId: ctx.sessionManager.getSessionId(), queued: ctx.hasPendingMessages(), hasUI: ctx.hasUI });
			if (args === "large") pi.sendMessage({ customType: "actual-host-large-transcript", content: '🧪\\"\n'.repeat(200000), display: false }, { triggerTurn: false });
			if (args === "error") throw new Error("literal host extension error");
			if (args === "hold") await new Promise((resolve) => setTimeout(resolve, 200));
		} });
	} });
	log({ type: "launch", role: role.name, tools: role.tools, hooks: launch.hooks.map((hook) => hook.name) });
	return launch;
}
