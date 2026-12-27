import { splitKnownThinkingSuffix } from "../src/shared/model-info.ts";

export type NativeHarnessId = "pi-sdk" | "codex-cli" | "cursor-cli" | "deepseek-dsh" | "claude-cli";

export type NativeHarnessRoute =
	| { harness: "pi-sdk"; launch: "pi-model" }
	| { harness: "codex-cli" | "cursor-cli" | "deepseek-dsh" | "claude-cli"; launch: "external-cli" };

export type NativeHarnessAccess = "read-only" | "workspace-write";

/** Pi SDK provider identities the native host reconstructs exactly. */
const NATIVE_SDK_MODEL_REFS = new Set(["openai/gpt-5.5", "openai/gpt-6.1-sol"]);

/** Pi SDK providers hosted without an allowlist: any registered third-party Claude route stays on the SDK. */
const NATIVE_SDK_ANY_MODEL_PROVIDERS = new Set(["openrouter"]);

/** Native providers with their own harness (model-routes table) or their own admission rules. */
const OTHER_ROUTED_PROVIDERS = new Set(["openai", "cursor", "deepseek", "openai-codex"]);

/**
 * Third-party Claude marketplaces (openrouter, github-copilot, ...) keep the Pi SDK: they are not the
 * Anthropic service, so their credentials and model ids must never be handed to Claude Code.
 * The SDK host admits every registered model of such a provider, not just the OpenAI identities.
 */
function isThirdPartySdkModelRef(ref: string): boolean {
	const [provider, id] = ref.split("/");
	if (!provider || !id) return false;
	if (OTHER_ROUTED_PROVIDERS.has(provider)) return false;
	return id.includes("/") || /claude/i.test(id);
}

/** SDK admission for a ref already routed to the Pi SDK. */
export function nativeSdkModelRef(ref: string): string {
	if (NATIVE_SDK_MODEL_REFS.has(ref) || NATIVE_SDK_ANY_MODEL_PROVIDERS.has(ref.split("/")[0] ?? "") || isThirdPartySdkModelRef(ref)) return ref;
	throw new Error(`Native backend supports ${[...NATIVE_SDK_MODEL_REFS].join(", ")}, openrouter/*, and other third-party Claude models only.`);
}

/** Outside the workbench, official Anthropic children run through the Claude Code CLI unless PI_SUBAGENTS_CLAUDE_CLI_ROUTE=0. Upstream's tests set it to 0, since they exercise the Pi path. */
export function claudeCliRouteEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.PI_SUBAGENTS_CLAUDE_CLI_ROUTE !== "0";
}

export function nativeHarnessRoute(modelRef: string): NativeHarnessRoute {
	const { baseModel } = splitKnownThinkingSuffix(modelRef);
	const provider = baseModel.split("/")[0] ?? "";
	switch (provider) {
		case "cursor":
			return { harness: "cursor-cli", launch: "external-cli" };
		case "deepseek":
			return { harness: "deepseek-dsh", launch: "external-cli" };
		case "openai-codex":
			return { harness: "codex-cli", launch: "external-cli" };
		case "anthropic":
			// The official Anthropic service only. Third-party Claude resellers run on the Pi SDK.
			return { harness: "claude-cli", launch: "external-cli" };
		case "openai":
			return { harness: "pi-sdk", launch: "pi-model" };
		default:
			return { harness: "pi-sdk", launch: "pi-model" };
	}
}

const WRITE_TOOLS = ["edit", "write", "bash"] as const;

export function nativeHarnessAccess(
	tools: readonly string[] | undefined,
	options?: { excludeTools?: readonly string[]; capabilityCeiling?: { allowedTools?: readonly string[] } },
): NativeHarnessAccess {
	const excluded = new Set(options?.excludeTools ?? []);
	const ceiling = options?.capabilityCeiling?.allowedTools;
	const writeCapable = (name: string) =>
		!excluded.has(name) && (ceiling === undefined || ceiling.includes(name));
	// Absent tools means inherit Pi's default write-capable set, not read-only.
	if (tools === undefined) {
		return WRITE_TOOLS.some(writeCapable) ? "workspace-write" : "read-only";
	}
	if (tools.some((tool) => (WRITE_TOOLS as readonly string[]).includes(tool) && writeCapable(tool))) return "workspace-write";
	return "read-only";
}

export function nativeHarnessAdapter(
	route: NativeHarnessRoute,
	access: NativeHarnessAccess,
): "cursor-agent" | "cursor-agent-writer" | "codex-exec" | "codex-exec-writer" | "deepseek-dsh" | "deepseek-dsh-writer" | "claude-code" | "claude-code-writer" | undefined {
	if (route.harness === "pi-sdk") return undefined;
	if (route.harness === "deepseek-dsh") return access === "workspace-write" ? "deepseek-dsh-writer" : "deepseek-dsh";
	if (route.harness === "cursor-cli") return access === "workspace-write" ? "cursor-agent-writer" : "cursor-agent";
	if (route.harness === "claude-cli") return access === "workspace-write" ? "claude-code-writer" : "claude-code";
	return access === "workspace-write" ? "codex-exec-writer" : "codex-exec";
}
