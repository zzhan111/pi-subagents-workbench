import { appendFileSync } from "node:fs";
import { type FauxResponseFactory, createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/** Deterministic zero-model streaming provider, slow tool and state probe for the /workbench hot-start harness. */
export const HOT_START_TEXT = Array.from({ length: 48 }, (_, index) => `hot-start-token-${index}`).join(" ");
export const HOT_START_FOLLOW_UP = "hot-start-follow-up-complete";

const logPath = process.env.PI_WORKBENCH_HOT_START_LOG;
function log(value: unknown) {
	if (logPath) appendFileSync(logPath, JSON.stringify(value) + "\n", { mode: 0o600 });
}

export default function (pi: ExtensionAPI) {
	const core = createFauxCore({ provider: "hot-start", api: "hot-start-faux", models: [{ id: "fixture" }], tokensPerSecond: 60, tokenSize: { min: 4, max: 4 } });
	let calls = 0;
	const respond = (context: Parameters<FauxResponseFactory>[0]) => {
		calls++;
		const messages = context.messages as { role: string; content?: unknown; toolName?: string }[];
		const lastUserIndex = messages.findLastIndex(message => message.role === "user");
		const lastUser = messages[lastUserIndex];
		const currentToolResults = messages.slice(lastUserIndex + 1).filter(message => message.role === "toolResult");
		const prompt = JSON.stringify(lastUser?.content ?? "");
		const toolResults = messages.filter((message) => message.role === "toolResult").map((message) => JSON.stringify(message.content));
		const tools = getCurrentTools(context.messages).map((tool) => tool.name);
		log({ type: "provider-call", call: calls, prompt, tools, toolResults });
		if (prompt.includes("run-native") && currentToolResults.length === 0) {
			return fauxAssistantMessage(fauxToolCall("subagent", { agent: "native-probe", task: "Return NATIVE-PROBE-COMPLETE", async: false, context: "fresh", artifacts: false, output: false, acceptance: false }), { stopReason: "toolUse" });
		}
		if (prompt.includes("run-child") && currentToolResults.length === 0) {
			return fauxAssistantMessage(fauxToolCall("subagent", { agent: "hot-probe", task: "old-generation-child", async: false, context: "fresh", artifacts: false, output: false, acceptance: false }), { stopReason: "toolUse" });
		}
		if (prompt.includes("run-tool") && !toolResults.some((text) => text.includes("hot-probe-sleep-done"))) {
			return fauxAssistantMessage(fauxToolCall("hot_probe_sleep", { ms: 1500 }), { stopReason: "toolUse" });
		}
		if (prompt.includes("follow-up")) return fauxAssistantMessage(fauxText(HOT_START_FOLLOW_UP));
		return fauxAssistantMessage(fauxText(HOT_START_TEXT));
	};
	core.setResponses(Array.from({ length: 16 }, () => respond));
	pi.registerProvider("hot-start", {
		baseUrl: "https://hot-start.fixture.invalid",
		apiKey: "hot-start-fixture-not-a-credential",
		api: core.api,
		models: [{ id: "fixture", name: "Hot-start fixture", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 4096 }],
		streamSimple: core.streamSimple,
	});

	if (process.env.PI_WORKBENCH_FIXTURE_URL) pi.registerProvider("openai", {
		baseUrl: process.env.PI_WORKBENCH_FIXTURE_URL,
		apiKey: "literal-fixture-key-not-a-credential", api: "openai-completions",
		models: [{ id: "gpt-6.1-sol", name: "Local HTTP fixture", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 4096 }],
	});

	pi.on("agent_settled", () => log({ type: "settled" }));
	pi.on("message_end", event => log({ type: "message-end", message: event.message }));

	let executions = 0;
	pi.registerTool({
		name: "hot_probe_sleep",
		label: "Hot-start probe sleep",
		description: "Sleep for a bounded time and report completion; deterministic fixture tool.",
		parameters: Type.Object({ ms: Type.Number() }),
		async execute(_id, params) {
			const execution = ++executions;
			log({ type: "tool-start", execution });
			await new Promise((resolveWait) => setTimeout(resolveWait, params.ms));
			log({ type: "tool-end", execution });
			return { content: [{ type: "text", text: `hot-probe-sleep-done-${execution}` }], details: { execution } };
		},
	});

	pi.registerCommand("hot-probe-state", {
		description: "Log hot-start harness state without a model turn.",
		async handler(label, ctx) {
			if (label === "wait-switched") {
				const deadline = Date.now() + 15000;
				while (!process.env.PI_SUBAGENT_LOCAL_BACKEND_MODULE && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
			}
			log({
				type: "state", label,
				sessionId: ctx.sessionManager.getSessionId(),
				idle: ctx.isIdle(),
				backend: process.env.PI_SUBAGENT_LOCAL_BACKEND_MODULE ?? null,
				registry: process.env.PI_NATIVE_WORKBENCH_DIR ?? null,
				commands: pi.getCommands().map((command) => command.name),
				tools: pi.getActiveTools(),
			});
		},
	});

	pi.on("session_start", async (event, ctx) => {
		const model = ctx.modelRegistry.find("hot-start", "fixture");
		if (!model || !(await pi.setModel(model))) throw new Error("hot-start fixture model unavailable");
		log({ type: "session_start", reason: event.reason, sessionId: ctx.sessionManager.getSessionId() });
	});
}
