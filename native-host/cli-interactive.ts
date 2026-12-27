import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { externalEnvironment, type ExternalCliRunResult, type runExternalCli } from "../src/runs/shared/external-cli-runner.ts";
import { preflightExternalCli, resolveExternalCliSpawn } from "../src/runs/shared/external-cli-preflight.ts";
import { resolveNodeExecutable } from "../src/shared/node-executable.ts";
import type { ExternalProcessStatus } from "../src/shared/types.ts";
import { SUBAGENT_STOPPED_MESSAGE, SUBAGENT_TIMED_OUT_MESSAGE } from "../src/shared/utils.ts";
import { quote } from "./pane-owner.ts";

export type InteractiveFamily = "claude" | "codex";
/** The caller's instructions and task, kept apart so the task alone is shown as the first message. */
export interface InteractivePrompt { system: string; task: string }
type RunInput = Parameters<typeof runExternalCli>[0];

/** No model turn has started, so the caller may still run the same task on the transcript route. */
export class InteractiveUnavailable extends Error {}

export interface InteractiveTimings {
	/** How long the program may take to accept the task before the transcript route is used instead. */
	startMs: number;
	/** How long the answer stays on screen; a message typed in the pane meanwhile continues the run. */
	settleMs: number;
	/** How long a turn interrupted in the pane may wait for the person's next message. */
	interruptedMs: number;
	/** How long a prompt that only the person at the pane can answer may stay open. */
	promptMs: number;
	/** Claude Code's own print-mode cap for background subagents and workflows. */
	backgroundMs: number;
	pollMs: number;
	termMs: number;
}
const TIMINGS: InteractiveTimings = { startMs: 60_000, settleMs: 2_500, interruptedMs: 5 * 60_000, promptMs: 2 * 60_000, backgroundMs: 10 * 60_000, pollMs: 100, termMs: 3_000 };
// Linux refuses a single argv entry of 128 KiB or more.
const MAX_TASK_ARG_BYTES = 100 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_LOG_BYTES = 8 * 1024 * 1024;
const MANAGED_SETTINGS = "/etc/claude-code";
const TERMINAL_ENV = ["TERM", "COLORTERM", "TERM_PROGRAM", "TERM_PROGRAM_VERSION", "LANG", "LC_ALL", "LC_CTYPE", "TZ"] as const;
const hook = fileURLToPath(new URL("./cli-event-hook.mjs", import.meta.url));

function unavailable(reason: string): never { throw new InteractiveUnavailable(reason); }
function readJson(file: string): Record<string, unknown> | undefined {
	try {
		const value = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
		return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
	} catch { return undefined; }
}
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";
const oneLine = (value: string): string => value.replace(/\s+/gu, " ").trim().slice(0, 200);

/** Every directory from `cwd` up to and including the repository root, or `cwd` alone outside a repository. */
function projectDirectories(cwd: string): string[] {
	const directories: string[] = [];
	for (let current = fs.realpathSync(cwd); ; current = path.dirname(current)) {
		directories.push(current);
		if (fs.existsSync(path.join(current, ".git"))) return directories;
		if (path.dirname(current) === current) return [directories[0]!];
	}
}
function ancestors(directory: string): string[] {
	const list = [directory];
	for (let current = directory; path.dirname(current) !== current; current = path.dirname(current)) list.push(path.dirname(current));
	return list;
}

// A leading `/`, `!`, `#`, `@` or `$` is a command to these programs, not part of a message.
function firstMessage(task: string): string {
	const message = /^\s*[/!#@$]/u.test(task) ? `Task:\n${task}` : task;
	if (!message.trim()) unavailable("the task is empty");
	if (Buffer.byteLength(message) > MAX_TASK_ARG_BYTES || message.includes("\0")) unavailable("the task is too long for the program's own prompt");
	return message;
}

const CLAUDE_VALUE_FLAGS = new Set(["--permission-mode", "--tools", "--allowedTools", "--mcp-config", "--setting-sources", "--model", "--effort"]);
const CLAUDE_FLAGS = new Set(["--strict-mcp-config", "--disable-slash-commands", "--no-chrome"]);
/** Print-only options have no meaning in the full interface; every limit must carry over or the run is refused. */
export function claudeInteractiveArgs(args: readonly string[]): string[] {
	const mapped: string[] = [];
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		if (arg === "-p" || arg === "--verbose" || arg === "--no-session-persistence") continue;
		if (arg === "--input-format" || arg === "--output-format") { index++; continue; }
		if (CLAUDE_FLAGS.has(arg)) { mapped.push(arg); continue; }
		if (CLAUDE_VALUE_FLAGS.has(arg) && args[index + 1] !== undefined) { mapped.push(arg, args[++index]!); continue; }
		unavailable(`option ${arg} has no equivalent in Claude Code's full interface`);
	}
	for (const required of ["--permission-mode", "--tools", "--strict-mcp-config", "--setting-sources"]) if (!mapped.includes(required)) unavailable(`the launch does not set ${required}`);
	return mapped;
}

const CODEX_PRIVATE_HOME_FLAGS = new Set(["--json", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "-"]);
export function codexInteractiveArgs(args: readonly string[]): { args: string[]; sandbox: string } {
	if (args[0] !== "exec") unavailable("the Codex launch is not an exec launch");
	for (const required of ["--ephemeral", "--ignore-user-config", "--ignore-rules"]) if (!args.includes(required)) unavailable(`the launch does not set ${required}`);
	const mapped: string[] = [];
	let sandbox: string | undefined;
	for (let index = 1; index < args.length; index++) {
		const arg = args[index]!;
		if (CODEX_PRIVATE_HOME_FLAGS.has(arg)) continue;
		const value = args[index + 1];
		if (value === undefined) unavailable(`option ${arg} has no equivalent in Codex's full interface`);
		if (arg === "--color" || arg === "--output-last-message") { index++; continue; }
		if (arg === "-s") { sandbox = value; index++; continue; }
		if (arg === "-c" && value === 'approval_policy="never"') { index++; continue; }
		if (arg === "-c" || arg === "-m") { mapped.push(arg, value); index++; continue; }
		unavailable(`option ${arg} has no equivalent in Codex's full interface`);
	}
	if (sandbox !== "read-only" && sandbox !== "workspace-write") unavailable("the launch does not set a known sandbox");
	return { args: ["-s", sandbox, "-a", "never", ...mapped], sandbox };
}

type Signal =
	| { kind: "started" }
	/** `continues` marks work inside a turn, which takes back an earlier end of that turn. */
	| { kind: "activity"; line?: string; continues?: true }
	| { kind: "finished"; output: string; waiting?: "command" | "agent" }
	| { kind: "failed"; error: string }
	| { kind: "interrupted" }
	| { kind: "prompt"; line: string };
interface Prepared {
	args: string[];
	env: NodeJS.ProcessEnv;
	settleMs?: number;
	read(): Signal[];
	thread?(): string | undefined;
	/** Removed as soon as the program is gone. */
	home?: string;
}

/** Complete JSON lines appended since the last call; a partly written line waits for the next one. */
function lineReader(file: () => string | undefined): () => Record<string, unknown>[] {
	let offset = 0;
	let pending = Buffer.alloc(0);
	return () => {
		const name = file();
		if (!name || !fs.existsSync(name)) return [];
		const descriptor = fs.openSync(name, "r");
		try {
			const size = fs.fstatSync(descriptor).size;
			if (size <= offset) return [];
			const chunk = Buffer.alloc(size - offset);
			const count = fs.readSync(descriptor, chunk, 0, chunk.length, offset);
			offset += count;
			pending = Buffer.concat([pending, chunk.subarray(0, count)]);
		} finally { fs.closeSync(descriptor); }
		const events: Record<string, unknown>[] = [];
		for (let end = pending.indexOf(10); end >= 0; end = pending.indexOf(10)) {
			const line = pending.subarray(0, end).toString("utf8").trim();
			pending = pending.subarray(end + 1);
			if (line) events.push(record(JSON.parse(line)));
		}
		return events;
	};
}

function prepareClaude(input: RunInput, prompt: InteractivePrompt, dir: string): Prepared {
	const env = externalEnvironment(input.environment?.allowlist, input.environment?.values);
	const home = env.HOME ?? os.homedir();
	const configDir = env.CLAUDE_CONFIG_DIR ?? path.join(home, ".claude");
	const state = readJson(env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, ".claude.json") : path.join(home, ".claude.json"));
	if (state?.hasCompletedOnboarding !== true) unavailable("Claude Code's first-run setup has not been completed");
	const projects = record(state.projects);
	if (!ancestors(fs.realpathSync(input.cwd)).some((directory) => record(projects[directory]).hasTrustDialogAccepted === true)) unavailable("Claude Code has not been told to trust this folder");
	if (env.ANTHROPIC_API_KEY) {
		const approved = record(state.customApiKeyResponses).approved;
		if (!Array.isArray(approved) || !approved.includes(env.ANTHROPIC_API_KEY.slice(-20))) unavailable("Claude Code has not been told to use ANTHROPIC_API_KEY");
	}
	const settings = readJson(path.join(configDir, "settings.json"));
	if (settings?.disableAllHooks === true) unavailable("hooks are turned off in the Claude Code settings");
	// An administrator can keep every other hook from running; the run would then never report back.
	const managed = [...fs.existsSync(MANAGED_SETTINGS) ? fs.readdirSync(MANAGED_SETTINGS, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".json")).map((name) => path.join(MANAGED_SETTINGS, name)) : [], path.join(configDir, "remote-settings.json")].map((file) => readJson(file));
	if (managed.some((value) => value?.allowManagedHooksOnly === true || value?.disableAllHooks === true)) unavailable("managed Claude Code settings only allow their own hooks");
	const userHooks = record(settings?.hooks);
	if (Array.isArray(userHooks.Stop) && userHooks.Stop.length > 0) unavailable("a Stop hook in the Claude Code settings may continue a finished turn");
	const eventsPath = path.join(dir, "events.jsonl");
	const command = [resolveNodeExecutable(), hook, eventsPath].map(quote).join(" ");
	const names = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "Notification", "Interrupt", "Stop", "StopFailure"];
	const settingsPath = path.join(dir, "settings.json");
	fs.writeFileSync(settingsPath, JSON.stringify({ hooks: Object.fromEntries(names.map((name) => [name, [{ hooks: [{ type: "command", command, timeout: 30 }] }]])) }), { mode: 0o600, flag: "wx" });
	const systemPath = path.join(dir, "instructions.md");
	fs.writeFileSync(systemPath, prompt.system, { mode: 0o600, flag: "wx" });
	const read = lineReader(() => eventsPath);
	const mapped = claudeInteractiveArgs(input.args ?? []);
	const launchMode = mapped[mapped.indexOf("--permission-mode") + 1];
	let mode = launchMode;
	return {
		args: ["--session-id", randomUUID(), ...mapped, "--settings", settingsPath, ...(prompt.system.trim() ? ["--append-system-prompt-file", systemPath] : []), "--", firstMessage(prompt.task)],
		// The first keeps print mode's --no-session-persistence; the second, its lack of self-updates.
		env: { ...env, CLAUDE_CODE_SKIP_PROMPT_HISTORY: "1", DISABLE_AUTOUPDATER: "1" },
		// A plugin's Stop hook cannot be seen from here; give a continued turn time to show itself.
		...(Object.values(record(settings?.enabledPlugins)).some(Boolean) ? { settleMs: 8_000 } : {}),
		read: () => read().flatMap((event): Signal[] => {
			const signals: Signal[] = [];
			if (typeof event.permission_mode === "string" && event.permission_mode !== mode) {
				mode = event.permission_mode;
				signals.push({ kind: "activity", line: `permission mode changed in the pane: ${mode} (started as ${launchMode}); permission prompts stay denied` });
			}
			const name = event.hook_event_name;
			if (name === "UserPromptSubmit") signals.push({ kind: "started" });
			else if (name === "PreToolUse") signals.push({ kind: "activity", line: `${text(event.tool_name)} ${oneLine(text(event.tool_summary))}`.trim(), continues: true });
			else if (name === "PermissionRequest") signals.push({ kind: "activity", line: `denied: ${text(event.tool_name)} asked for permission`, continues: true });
			else if (name === "Interrupt") signals.push({ kind: "interrupted" });
			else if (name === "Notification" && ["permission_prompt", "elicitation_dialog", "elicitation_url_dialog"].includes(text(event.notification_type))) signals.push({ kind: "prompt", line: oneLine(text(event.message)) || "a prompt" });
			else if (name === "StopFailure") signals.push({ kind: "failed", error: [text(event.last_assistant_message) || `Claude Code reported ${text(event.error) || "an error"}.`, text(event.error_details)].filter(Boolean).join("\n").slice(0, 4_096) });
			else if (name === "Stop") {
				const tasks = Array.isArray(event.background_tasks) ? event.background_tasks.map(record) : [];
				const wakeup = Array.isArray(event.session_crons) && event.session_crons.some((entry) => record(entry).recurring === false);
				signals.push({ kind: "finished", output: text(event.last_assistant_message), ...(wakeup || tasks.some((task) => task.type === "shell") ? { waiting: "command" as const } : tasks.length ? { waiting: "agent" as const } : {}) });
			} else signals.push({ kind: "activity" });
			return signals;
		}),
	};
}

function codexItemLine(item: Record<string, unknown>): string | undefined {
	if (item.type === "UserMessage" || item.type === "Reasoning") return undefined;
	const content = Array.isArray(item.content) ? item.content.map((part) => text(record(part).text)).join(" ") : "";
	const command = Array.isArray(item.command) ? item.command.join(" ") : text(item.command);
	return oneLine(content || command ? `${item.type === "AgentMessage" ? "" : `${text(item.type)} `}${content || command}` : text(item.type)) || undefined;
}

const CODEX_HOME_PREFIX = "pi-workbench-";
const STALE_HOME_MS = 7 * 24 * 60 * 60_000;
function prepareCodex(input: RunInput, prompt: InteractivePrompt): Prepared {
	const env = externalEnvironment(input.environment?.allowlist, input.environment?.values);
	const mapped = codexInteractiveArgs(input.args ?? []);
	const message = firstMessage(prompt.task);
	// exec prefers this key over the file login; the full interface would silently bill the other account.
	if (env.CODEX_API_KEY) unavailable("CODEX_API_KEY is only read by codex exec");
	const userHome = env.CODEX_HOME ?? path.join(env.HOME ?? os.homedir(), ".codex");
	const login = path.join(userHome, "auth.json");
	if (!fs.existsSync(login)) unavailable("Codex has no file login (auth.json)");
	const directories = projectDirectories(input.cwd);
	const project = directories.find((directory) => path.resolve(directory, ".codex") !== path.resolve(userHome) && fs.existsSync(path.join(directory, ".codex")));
	if (project) unavailable("this project has its own .codex settings, which only codex exec can ignore");
	// A run-owned home is what --ephemeral, --ignore-user-config and --ignore-rules are to exec:
	// no user config, no rules, and the session file goes away with the run. Login writes follow the link.
	// It lives beside Codex's own scratch files, not in the run directory: Codex wants its home outside
	// the system temp directory, and there a sandboxed command could rewrite the session file.
	const scratch = path.join(fs.realpathSync(userHome), "tmp");
	fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
	for (const name of fs.readdirSync(scratch).filter((entry) => entry.startsWith(CODEX_HOME_PREFIX))) {
		// Left by a host that was killed; no run lasts this long.
		if (Date.now() - fs.statSync(path.join(scratch, name)).mtimeMs > STALE_HOME_MS) fs.rmSync(path.join(scratch, name), { recursive: true, force: true });
	}
	const home = fs.mkdtempSync(path.join(scratch, CODEX_HOME_PREFIX));
	for (const name of ["auth.json", "installation_id", "AGENTS.md", "AGENTS.override.md", "skills"]) {
		if (fs.existsSync(path.join(userHome, name))) fs.symlinkSync(fs.realpathSync(path.join(userHome, name)), path.join(home, name));
	}
	const trusted = [...new Set([directories[0]!, directories.at(-1)!])];
	fs.writeFileSync(path.join(home, "config.toml"), [
		`developer_instructions = ${JSON.stringify(prompt.system.trim())}`,
		'approval_policy = "never"',
		`sandbox_mode = ${JSON.stringify(mapped.sandbox)}`,
		"check_for_update_on_startup = false",
		"[tui]",
		"show_tooltips = false",
		"[features]",
		"plugins = false",
		"apps = false",
		"tui_workspace = false",
		// The full interface adds a tool server of its own that can start threads and create worktrees
		// outside the sandbox. exec has none, so take its name; only reading this run's own thread stays.
		"[mcp_servers.codex_tui]",
		'url = "http://127.0.0.1:9/mcp"',
		"enabled = false",
		// The folder question is answered by the launch itself, as --skip-git-repo-check does for exec.
		...trusted.flatMap((directory) => [`[projects.${JSON.stringify(directory)}]`, 'trust_level = "trusted"']),
		"",
	].join("\n"), { mode: 0o600, flag: "wx" });
	let rollout: string | undefined;
	let thread: string | undefined;
	const sessions = path.join(home, "sessions");
	const read = lineReader(() => {
		if (!rollout && fs.existsSync(sessions)) {
			// Child threads get their own file later; the root thread's file is always the first one.
			const files = fs.readdirSync(sessions, { recursive: true, encoding: "utf8" }).filter((name) => /rollout-[^/]*\.jsonl$/u.test(name)).sort();
			if (files[0]) rollout = path.join(sessions, files[0]);
		}
		return rollout;
	});
	return {
		args: ["--no-daemon", ...mapped.args, "--", message],
		env: { ...env, CODEX_HOME: home },
		home,
		thread: () => thread,
		read: () => read().flatMap((event): Signal[] => {
			const payload = record(event.payload);
			if (event.type === "session_meta") { thread ??= text(payload.id) || undefined; return [{ kind: "activity" }]; }
			if (event.type !== "event_msg") return [{ kind: "activity" }];
			if (payload.type === "task_started") return [{ kind: "started" }];
			if (payload.type === "turn_aborted") return [{ kind: "interrupted" }];
			if (payload.type === "task_complete") {
				const failure = payload.error;
				if (failure) return [{ kind: "failed", error: (text(record(failure).message) || text(failure) || "Codex reported a failed turn.").slice(0, 4_096) }];
				return [{ kind: "finished", output: text(payload.last_agent_message) }];
			}
			const line = payload.type === "item_completed" ? codexItemLine(record(payload.item)) : undefined;
			return [{ kind: "activity", ...(line ? { line } : {}) }];
		}),
	};
}

function processStat(pid: number): { ppid: number; start: string; state: string } | undefined {
	try {
		const fields = fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)!.split(" ");
		return { state: fields[0]!, ppid: Number(fields[1]), start: fields[19]! };
	} catch { return undefined; }
}
/** The program shares the host's foreground process group, so its tree is tracked by parentage and start time. */
function createTree(root: number) {
	const known = new Map<number, string>();
	const start = processStat(root)?.start;
	if (start) known.set(root, start);
	const liveAt = (pid: number) => {
		const stat = processStat(pid);
		return stat && stat.start === known.get(pid) && stat.state !== "Z" ? stat : undefined;
	};
	const scan = () => {
		const rows = fs.readdirSync("/proc").filter((name) => /^\d+$/u.test(name)).map((name) => ({ pid: Number(name), stat: processStat(Number(name)) }));
		for (let grown = true; grown;) {
			grown = false;
			for (const { pid, stat } of rows) if (stat && !known.has(pid) && known.has(stat.ppid) && liveAt(stat.ppid)) { known.set(pid, stat.start); grown = true; }
		}
	};
	const live = () => [...known.keys()].filter((pid) => liveAt(pid));
	const signal = (pids: readonly number[], name: NodeJS.Signals) => { for (const pid of pids) if (liveAt(pid)) try { process.kill(pid, name); } catch { /* already gone */ } };
	const gone = async (ms: number, pids: () => number[]) => {
		for (const deadline = Date.now() + ms; pids().length > 0;) {
			if (Date.now() > deadline) return false;
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		return true;
	};
	return {
		scan,
		rootState: () => liveAt(root)?.state,
		resume: () => signal([root], "SIGCONT"),
		/** The program first, so it can restore the terminal; then whatever it left behind. */
		async terminate(termMs: number): Promise<number[]> {
			scan();
			signal([root], "SIGTERM");
			if (!await gone(termMs, () => live().filter((pid) => pid === root))) scan();
			signal(live(), "SIGTERM");
			if (!await gone(1_000, live)) { signal(live(), "SIGKILL"); await gone(1_000, live); }
			return live();
		},
	};
}

const RESET_TERMINAL = "\u001b[?1049l\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?1004l\u001b[?2004l\u001b[<u\u001b[>4m\u001b[?25h\u001b[0m";
export const CLEAR_TERMINAL = "\u001b[2J\u001b[3J\u001b[H";
function restoreTerminal() {
	if (!process.stdout.isTTY) return;
	process.stdout.write(RESET_TERMINAL);
	spawnSync("stty", ["sane"], { stdio: ["inherit", "ignore", "ignore"] });
}

/**
 * Run Claude Code or Codex in its own full interface on this pane's terminal and settle it like a
 * print/exec run. Completion comes from the program's own records (Claude Code hooks, Codex's
 * session file), never from the screen. Throws InteractiveUnavailable only while no turn has begun.
 */
export async function runInteractiveCli(input: RunInput, options: {
	family: InteractiveFamily;
	prompt: InteractivePrompt;
	/** Run-owned private directory; the caller removes it. */
	privateDir: string;
	/** Written by the supervisor server once this run's program has listed its tools. */
	supervisorReadyPath?: string;
	timings?: Partial<InteractiveTimings>;
	onThread?: (threadId: string) => void;
}): Promise<ExternalCliRunResult> {
	const timings = { ...TIMINGS, ...options.timings };
	if (process.platform !== "linux") unavailable("the full interface needs Linux process tracking");
	if (!process.stdin.isTTY || !process.stdout.isTTY) unavailable("the pane has no terminal");
	if (options.supervisorReadyPath) fs.rmSync(options.supervisorReadyPath, { force: true });
	const startedAt = Date.now();
	const dir = fs.mkdtempSync(path.join(options.privateDir, "interactive-"));
	const prepared = options.family === "claude" ? prepareClaude(input, options.prompt, dir) : prepareCodex(input, options.prompt);
	const env: NodeJS.ProcessEnv = { ...prepared.env };
	for (const key of TERMINAL_ENV) if (process.env[key] !== undefined) env[key] ??= process.env[key];
	const removeHome = () => { if (prepared.home) fs.rmSync(prepared.home, { recursive: true, force: true }); };
	const preflight = input.preflight ? (() => {
		try { return preflightExternalCli(input.command, input.preflight, prepared.env, input.cwd); }
		// The transcript route repeats the check and reports it in full.
		catch (error) { removeHome(); return unavailable(error instanceof Error ? error.message : String(error)); }
	})() : undefined;
	const launch = resolveExternalCliSpawn(preflight?.binaryPath ?? input.command, prepared.args, env);
	const stdoutPath = path.join(input.asyncDir, `external-${input.stepIndex}.stdout.log`);
	const stderrPath = path.join(input.asyncDir, `external-${input.stepIndex}.stderr.log`);
	fs.writeFileSync(stdoutPath, "");
	fs.writeFileSync(stderrPath, "");
	let stdoutBytes = 0;
	const log = (line: string) => {
		const bytes = Buffer.from(`${line}\n`);
		if (stdoutBytes + bytes.length > MAX_LOG_BYTES) return;
		stdoutBytes += bytes.length;
		fs.appendFileSync(stdoutPath, bytes);
	};
	const ignored: NodeJS.Signals[] = ["SIGINT", "SIGQUIT", "SIGTSTP"];
	const ignore = () => {};
	for (const name of ignored) process.on(name, ignore);
	process.stdout.write(CLEAR_TERMINAL);
	// The program needs the terminal itself: same foreground process group, inherited descriptors.
	const child = spawn(launch.command, launch.args, { cwd: input.cwd, env, stdio: "inherit", shell: false, detached: false });
	let spawnError: Error | undefined;
	let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
	child.once("error", (error) => { spawnError = error; exit ??= { code: 1, signal: null }; });
	child.once("exit", (code, signal) => { exit = { code, signal }; });
	const tree = child.pid === undefined ? undefined : createTree(child.pid);
	const status: ExternalProcessStatus = { ...(child.pid === undefined ? {} : { pid: child.pid }), startedAt, paneInterface: "full", stdoutPath, stderrPath, ...(input.finalOutputPath ? { finalOutputPath: input.finalOutputPath } : {}) };
	let requested: "stop" | "timeout" | undefined;
	try {
		input.onProcess?.(status);
		input.registerStop?.(() => { requested ??= "stop"; });
		input.registerTimeout?.(() => { requested ??= "timeout"; });
		const label = options.family === "claude" ? "Claude Code" : "Codex";
		const settleMs = Math.max(timings.settleMs, options.timings?.settleMs === undefined ? prepared.settleMs ?? 0 : 0);
		let began = false;
		let reported = false;
		let timedStart = false;
		let pending: { at: number; output?: string; error?: string; open?: true } | undefined;
		let waitingSince: number | undefined;
		let notedThread = false;
		let nextScan = 0;
		const apply = () => {
			for (const signal of prepared.read()) {
				reported = true;
				if (signal.kind === "started") { if (!began) log(`${label} started the task`); began = true; pending = undefined; waitingSince = undefined; }
				else if (signal.kind === "activity") { if (signal.line) log(signal.line); if (signal.continues) pending = undefined; }
				else if (signal.kind === "prompt") { log(`waiting in the pane: ${signal.line}`); pending = { at: Date.now() + timings.promptMs, error: `${label} asked something only the person at its pane could answer: ${signal.line}` }; }
				else if (signal.kind === "interrupted") { log("interrupted in the pane"); pending = { at: Date.now() + timings.interruptedMs, open: true, error: `${label} was interrupted in its pane and got no further message.` }; }
				else if (signal.kind === "failed") { log(`failed: ${oneLine(signal.error)}`); pending = { at: Date.now() + settleMs, error: signal.error }; }
				else {
					log(signal.output);
					if (signal.waiting) {
						waitingSince ??= Date.now();
						// Print mode waits for commands without a cap and for background agents up to ten minutes.
						pending = signal.waiting === "command" ? undefined : { at: waitingSince + timings.backgroundMs, output: signal.output };
					} else pending = { at: Date.now() + settleMs, output: signal.output };
				}
			}
			const thread = notedThread ? undefined : prepared.thread?.();
			if (thread) { notedThread = true; options.onThread?.(thread); }
		};
		while (true) {
			apply();
			if (requested || exit || pending && Date.now() >= pending.at) break;
			if (!began && Date.now() - startedAt > timings.startMs) { timedStart = true; break; }
			if (Date.now() >= nextScan) {
				tree?.scan();
				// Ctrl+Z would hide the program behind a shell that is not there.
				if (tree?.rootState() === "T") tree.resume();
				nextScan = Date.now() + 1_000;
			}
			await new Promise((resolve) => setTimeout(resolve, timings.pollMs));
		}
		const left = await tree?.terminate(timings.termMs) ?? [];
		for (const deadline = Date.now() + 1_000; !exit && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 25));
		apply();
		// An interrupted turn was still open, so leaving the program is what ended it.
		if (exit && pending?.open && Date.now() < pending.at) pending = undefined;
		restoreTerminal();
		// A program that reported nothing at all may still have worked; running the task again could do it twice.
		const mayRunAgain = spawnError !== undefined || exit && !began && (exit.code ?? 1) !== 0 && !timedStart || reported;
		if (!requested && !began && left.length === 0 && mayRunAgain) unavailable(spawnError?.message ?? (!timedStart ? `${label} closed before it took the task` : `${label} did not take the task in time`));
		const supervisorMissing = options.supervisorReadyPath && !fs.existsSync(options.supervisorReadyPath);
		const answer = pending && pending.error === undefined ? pending.output ?? "" : undefined;
		const error = requested === "stop" ? input.stopMessage ?? SUBAGENT_STOPPED_MESSAGE
			: requested === "timeout" ? input.timeoutMessage ?? SUBAGENT_TIMED_OUT_MESSAGE
				: left.length > 0 ? "Process-tree cleanup failed: verification-failed."
					: !began && !reported ? `${label} did not report whether it took the task, so it was not run again. PI_NATIVE_CLI_INTERFACE=transcript avoids the full interface.`
					: pending?.error ?? (answer === undefined ? `${label} was closed in its pane before it finished.`
						: supervisorMissing ? `${label} did not connect the required supervisor server.`
							: !answer ? `${label} finished without a final message.`
								: Buffer.byteLength(answer) > MAX_OUTPUT_BYTES ? `${label}'s final message exceeded its byte limit.` : undefined);
		if (!error && input.finalOutputPath) fs.writeFileSync(input.finalOutputPath, answer!, { mode: 0o600 });
		const endedAt = Date.now();
		// A finished program idles until the host closes it, so its own exit says nothing about the task.
		const exitCode = error ? 1 : 0;
		const externalProcess: ExternalProcessStatus = { ...status, endedAt, durationMs: endedAt - startedAt, exitCode, processSignal: null, stdoutBytes, stderrBytes: 0 };
		input.onProcess?.(externalProcess);
		return {
			output: error ? "" : answer!,
			exitCode,
			...(error ? { error } : {}),
			...(requested === "timeout" ? { timedOut: true } : {}),
			...(requested === "stop" ? { stopped: true } : {}),
			processSignal: null,
			externalProcess,
			parserTerminal: error ? { state: "failed", error: error.slice(0, 4_096) } : { state: "completed", output: answer! },
			...(preflight ? { preflight } : {}),
		};
	} catch (error) {
		await tree?.terminate(timings.termMs);
		restoreTerminal();
		throw error;
	} finally {
		input.registerStop?.(undefined);
		input.registerTimeout?.(undefined);
		removeHome();
		for (const name of ignored) process.off(name, ignore);
	}
}
