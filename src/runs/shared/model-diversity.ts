import { resolveAgentName, type AgentConfig } from "../../agents/agents.ts";
import { splitKnownThinkingSuffix, type ModelInfo } from "../../shared/model-info.ts";
import { resolveEffectiveSubagentModel, type ParentModel } from "./model-resolution.ts";

/**
 * Batch model-diversity policy for `runs.all(items, { modelDiversity })`.
 *
 * A workflow that asks for several independent model opinions (arena candidates, cross-model
 * research) must get them: fresh contexts on one model are not diversity. The check runs on the
 * launch model each child would actually get (child model, workflow default, agent model,
 * parent inheritance), before any child of the batch starts.
 */
export interface ModelDiversityPolicy {
	minFamilies: number;
}

export interface ResolvedBatchModel {
	key: string;
	agent?: string;
	model?: string;
	family?: string;
	error?: string;
}

/**
 * Model families recognised from the model id (never the provider): the same Claude through
 * anthropic, openrouter or bedrock is one family, and a thinking suffix is not a new model.
 * Routing aliases such as `cursor/default` or `*-auto` name no family, so they cannot prove diversity.
 */
const FAMILY_PATTERNS: Array<[family: string, pattern: RegExp]> = [
	["claude", /claude|opus|sonnet|haiku|fable/],
	["gpt", /^(?:gpt|chatgpt|o\d|codex)|codex/],
	["gemini", /gemini|gemma/],
	["deepseek", /deepseek/],
	["grok", /grok/],
	["qwen", /qwen|qwq/],
	["kimi", /kimi|moonshot/],
	["glm", /glm/],
	["llama", /llama/],
	["mistral", /mistral|mixtral|codestral|devstral|magistral/],
	["minimax", /minimax/],
];

export function modelFamily(modelRef: string): string | undefined {
	const base = splitKnownThinkingSuffix(modelRef.trim()).baseModel;
	const leaf = base.slice(base.lastIndexOf("/") + 1).toLowerCase();
	if (/(?:^|[-_.])auto$/.test(leaf)) return undefined;
	return FAMILY_PATTERNS.find(([, pattern]) => pattern.test(leaf))?.[0];
}

export function normalizeModelDiversityPolicy(value: unknown, batchSize: number): ModelDiversityPolicy {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("runs.all modelDiversity must be an object like { minFamilies: 2 }.");
	for (const field of Object.keys(value)) if (field !== "minFamilies") throw new Error(`runs.all modelDiversity contains unsupported field '${field}'.`);
	const minFamilies = (value as { minFamilies?: unknown }).minFamilies;
	if (!Number.isInteger(minFamilies) || (minFamilies as number) < 2) throw new Error("runs.all modelDiversity.minFamilies must be an integer of at least 2.");
	if ((minFamilies as number) > batchSize) throw new Error(`runs.all modelDiversity.minFamilies (${minFamilies}) exceeds the batch size (${batchSize}).`);
	return { minFamilies: minFamilies as number };
}

/**
 * The launch model a workflow child would get, resolved the way a native launch resolves it.
 * Throws nothing: an unresolvable or unavailable model is reported as `error`, never replaced.
 */
export function resolveWorkflowChildLaunchModel(input: {
	key: string;
	params: Record<string, unknown>;
	workflowDefaults: Record<string, unknown>;
	agents: AgentConfig[];
	parentModel?: ParentModel;
	availableModels: ModelInfo[];
}): ResolvedBatchModel {
	const agentName = typeof input.params.agent === "string" ? input.params.agent.trim() : undefined;
	const agent = agentName ? resolveAgentName(agentName, input.agents).agent : undefined;
	const base = { key: input.key, ...(agentName ? { agent: agentName } : {}) };
	if (!agent) return { ...base, error: agentName ? `unknown agent '${agentName}'` : "no agent" };
	if (agent.runner?.type === "external-cli" || agent.runner?.type === "external-job") {
		return { ...base, error: "external runner's launch model cannot prove diversity" };
	}
	const requested = input.params.model ?? input.workflowDefaults.model;
	if (requested !== undefined && typeof requested !== "string" && typeof requested !== "boolean") {
		return { ...base, error: "invalid launch model override" };
	}
	let model: string | undefined;
	try {
		model = resolveEffectiveSubagentModel(requested, agent.model, input.parentModel, input.availableModels, agent.modelProvider ?? input.parentModel?.provider);
	} catch (error) {
		return { ...base, error: error instanceof Error ? error.message : String(error) };
	}
	if (!model) return { ...base, error: "no launch model resolved" };
	const baseModel = splitKnownThinkingSuffix(model).baseModel;
	if (!input.availableModels.some((entry) => entry.fullId === baseModel)) return { ...base, model, error: `model '${baseModel}' is not available in the active Pi model registry` };
	const family = modelFamily(model);
	return { ...base, model, ...(family ? { family } : { error: `model '${baseModel}' names no known model family` }) };
}

function describe(entry: ResolvedBatchModel): string {
	return `${entry.key}${entry.agent ? ` (${entry.agent})` : ""} -> ${entry.model ?? "?"}${entry.family ? ` [${entry.family}]` : ""}${entry.error ? `: ${entry.error}` : ""}`;
}

/** Throw before launch when the resolved batch cannot prove the requested number of model families. */
export function assertBatchModelDiversity(policy: ModelDiversityPolicy, entries: ResolvedBatchModel[]): void {
	const families = new Set(entries.map((entry) => entry.family).filter((family): family is string => family !== undefined));
	const unresolved = entries.filter((entry) => entry.error);
	if (unresolved.length === 0 && families.size >= policy.minFamilies) return;
	const reason = unresolved.length > 0
		? `${unresolved.length} child model(s) could not be resolved to a known family`
		: `only ${families.size} distinct model famil${families.size === 1 ? "y" : "ies"} resolved`;
	throw new Error(`runs.all modelDiversity requires ${policy.minFamilies} distinct model families; ${reason}. No child in this batch was launched. Resolved launch models:\n${entries.map((entry) => `- ${describe(entry)}`).join("\n")}\nSet an explicit model on each item (for example model: 'anthropic/...', 'openai-codex/...') from different families; fresh contexts or different providers of one family do not count.`);
}
