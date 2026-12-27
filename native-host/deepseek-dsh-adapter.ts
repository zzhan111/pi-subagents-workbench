import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExternalCliPreflightSpec } from "../src/runs/shared/external-cli-preflight.ts";
import { classifyTrailingExternalCliEvent, parseExternalCliJsonlEvent, type ExternalCliParser, type ExternalCliParserProgress, type ExternalCliParserTerminal } from "../src/runs/shared/external-cli-runner.ts";
import { resolveNodeExecutable } from "../src/shared/node-executable.ts";
import { getAgentDir } from "../src/shared/utils.ts";

const MAX_EVENT_TYPE_LENGTH = 128;
const MAX_ERROR_LENGTH = 4_096;

function dshErrorMessage(event: Record<string, unknown>, fallback: string): string {
	for (const value of [event.error, event.message, event.text]) {
		if (typeof value === "string" && value.trim()) return value.trim().slice(0, MAX_ERROR_LENGTH);
		if (value && typeof value === "object" && !Array.isArray(value)) {
			const message = (value as Record<string, unknown>).message;
			if (typeof message === "string" && message.trim()) return message.trim().slice(0, MAX_ERROR_LENGTH);
		}
	}
	return fallback;
}

export function createDeepSeekDshJsonlParser(): ExternalCliParser {
	let eventCount = 0;
	let terminal: ExternalCliParserTerminal | undefined;
	return {
		parseLine(line): ExternalCliParserProgress {
			const event = parseExternalCliJsonlEvent(line, "DeepSeek dsh", MAX_EVENT_TYPE_LENGTH);
			// Real CLIs can emit trailing lifecycle events after the terminal one; only those are
			// ignored. A trailing error or failed terminal must still fail the run.
			if (terminal) {
				eventCount += 1;
				const trailing = classifyTrailingExternalCliEvent(event);
				if (trailing === "failure") {
					terminal = { state: "failed", error: dshErrorMessage(event, "DeepSeek dsh reported a trailing failure event.") };
				}
				return { phase: terminal.state, eventCount };
			}
			eventCount += 1;
			if (event.type === "final" && typeof event.text === "string" && event.text.trim()) {
				terminal = { state: "completed", output: event.text.trim() };
			} else if (event.type === "error") {
				terminal = { state: "failed", error: dshErrorMessage(event, "DeepSeek dsh reported an error event.") };
			} else if (event.type === "status" && event.phase === "turn_end") {
				const reason = event.reason;
				if (reason && typeof reason === "object" && !Array.isArray(reason)) {
					const kind = (reason as Record<string, unknown>).kind;
					if (typeof kind === "string" && kind && kind !== "completed") {
						terminal = { state: "failed", error: `DeepSeek dsh turn ended with reason ${kind}.` };
					}
				}
			}
			return { phase: terminal ? terminal.state : "streaming", eventCount };
		},
		finish(): ExternalCliParserTerminal | undefined {
			return terminal;
		},
	};
}

export const DEEPSEEK_DSH_ADAPTER_ID = "deepseek-dsh" as const;
export const DEEPSEEK_DSH_WRITER_ADAPTER_ID = "deepseek-dsh-writer" as const;

const DEFAULT_DSH_BIN = path.join(os.homedir(), ".local/share/pi-deepseek-harness/venv/bin/dsh");
const LAUNCH_WRAPPER = fileURLToPath(new URL("./deepseek-launch.mjs", import.meta.url));
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/** Local preflight with validate(); never round-trip through JSON. */
export function createDeepSeekDshPreflight(
	adapter: typeof DEEPSEEK_DSH_ADAPTER_ID | typeof DEEPSEEK_DSH_WRITER_ADAPTER_ID,
	prefix: readonly string[],
): ExternalCliPreflightSpec {
	return {
		id: adapter,
		versionArgs: [...prefix, "--version"],
		helpArgs: [...prefix, "headless", "--help"],
		validate(result) {
			if (!result.version.trim()) throw new Error(`Unsupported DeepSeek Harness version response: ${JSON.stringify(result.version)}.`);
			for (const required of ["--session-id", "--json", "`-`", "reads stdin"]) {
				if (!result.help.includes(required)) throw new Error(`DeepSeek Harness help does not document required option ${JSON.stringify(required)}.`);
			}
		},
	};
}

export const DEEPSEEK_DSH_ENV_ALLOWLIST = [
	"PATH",
	"HOME",
	"USERPROFILE",
	"PI_DSH_BIN",
	"PI_MODELS_JSON",
	"DSH_HOME",
	"DEEPSEEK_API_KEY",
	"DEEPSEEK_BASE_URL",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"NO_PROXY",
	"http_proxy",
	"https_proxy",
	"no_proxy",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
] as const;

function assertModelId(model: string): string {
	if (!MODEL_ID_PATTERN.test(model)) {
		throw new Error(`DeepSeek model id ${JSON.stringify(model)} cannot be expressed in a dsh patch; refusing before pane allocation.`);
	}
	return model;
}

function resolveDshBinary(command: string): string {
	if (path.isAbsolute(command)) return command;
	if (command === "dsh" || command === "deepseek-dsh") return process.env.PI_DSH_BIN || DEFAULT_DSH_BIN;
	return command;
}

function writeBasePatch(patchPath: string, input: { readOnly: boolean; model: string }): void {
	const mode = input.readOnly ? "read-only" : "workspace-write";
	const model = assertModelId(input.model);
	const body = [
		"- id: sandbox-policy",
		"  config:",
		`    mode: ${mode}`,
		"    workspaceRoot: !!js process.cwd()",
		"- id: agent-default-model",
		"  config:",
		"    provider: deepseek-official",
		`    model: ${model}`,
		"- id: session-log-deepseek",
		"  disabled: true",
		"",
	].join("\n");
	fs.writeFileSync(patchPath, body, { encoding: "utf8", mode: 0o600, flag: "wx" });
	fs.chmodSync(patchPath, 0o600);
}

export function resolveDeepSeekDshLaunch(input: {
	adapter: typeof DEEPSEEK_DSH_ADAPTER_ID | typeof DEEPSEEK_DSH_WRITER_ADAPTER_ID;
	command: string;
	cwd: string;
	asyncDir: string;
	stepIndex: number;
	/** The caller owns model selection; silently substituting a model would break the launch contract. */
	model: string;
	readOnly?: boolean;
	/** Test-only executable prefix ahead of the launch wrapper. */
	commandPrefixArgs?: readonly string[];
}): {
	command: string;
	args: string[];
	finalOutputPath?: undefined;
	promptFilePath?: undefined;
	temporaryDirectories: string[];
	environment: { allowlist: readonly string[]; values: Readonly<Record<string, string>> };
	preflight: ExternalCliPreflightSpec;
	parser: ExternalCliParser;
	patchPath: string;
} {
	if (!input.model?.trim()) throw new Error("DeepSeek dsh launch requires an exact model id; refusing before pane allocation.");
	const readOnly = input.readOnly ?? input.adapter === DEEPSEEK_DSH_ADAPTER_ID;
	const dshBin = resolveDshBinary(input.command);
	const patchDirectory = path.join(input.asyncDir, `external-${input.stepIndex}.dsh-patch`);
	const patchPath = path.join(patchDirectory, "cordis.patch.yml");
	const dshHome = path.join(input.asyncDir, `external-${input.stepIndex}.dsh-home`);
	fs.rmSync(patchDirectory, { recursive: true, force: true });
	fs.mkdirSync(patchDirectory, { recursive: true, mode: 0o700 });
	fs.chmodSync(patchDirectory, 0o700);
	writeBasePatch(patchPath, { readOnly, model: input.model.trim() });
	const node = resolveNodeExecutable();
	const prefix = [...(input.commandPrefixArgs ?? []), LAUNCH_WRAPPER];
	const args = [...prefix, "--profile", "headless", "--patch", patchPath, "--json", "-"];
	return {
		command: node,
		args,
		temporaryDirectories: [patchDirectory, dshHome],
		environment: {
			allowlist: DEEPSEEK_DSH_ENV_ALLOWLIST,
			values: {
				PI_DSH_BIN: dshBin,
				DSH_HOME: dshHome,
				// Pin the session agent dir so isolated children do not fall back to ~/.pi/agent/models.json.
				PI_MODELS_JSON: path.join(getAgentDir(), "models.json"),
			},
		},
		preflight: createDeepSeekDshPreflight(input.adapter, prefix),
		parser: createDeepSeekDshJsonlParser(),
		patchPath,
	};
}
