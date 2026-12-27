import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = mkdtempSync(join(tmpdir(), "pi-workbench-reload-"));
const agentDir = join(scratch, "agent");
const cwd = join(scratch, "workspace");
const logPath = join(scratch, "reload.jsonl");
const herdrLog = join(scratch, "herdr.jsonl");
const stubHerdr = join(root, "test/support/stub-herdr.mjs");
mkdirSync(join(agentDir, "extensions", "subagent"), { recursive: true });
mkdirSync(cwd);
writeFileSync(join(agentDir, "extensions", "subagent", "config.json"), JSON.stringify({
	asyncByDefault: false, forceTopLevelAsync: false, defaultSubagentContext: "fresh", maxSubagentSpawnsPerSession: 8,
}));
chmodSync(stubHerdr, 0o755);

const env = { ...process.env };
for (const key of Object.keys(env)) if (/^(HERDR_|PI_SUBAGENT_|PI_INTERCOM_|PI_NATIVE_)/u.test(key)) delete env[key];
Object.assign(env, {
	PI_CODING_AGENT_DIR: agentDir,
	PI_OFFLINE: "1",
	PI_TELEMETRY: "0",
	PI_WORKBENCH_RELOAD_LOG: logPath,
	PI_WORKBENCH_HERDR_LOG: herdrLog,
	HERDR_ENV: "1",
	HERDR_PANE_ID: "pane-reload",
	HERDR_TAB_ID: "tab-reload",
	HERDR_WORKSPACE_ID: "ws-reload",
	HERDR_BIN_PATH: stubHerdr,
	TMPDIR: scratch,
});

const piBin = process.env.PI_BIN ?? join(root, "native-host/node_modules/.bin/pi");
const child = spawn(piBin, [
	"--mode", "rpc",
	"--model", "openai-codex/gpt-6.1-sol",
	"--no-session",
	"--no-extensions",
	"--no-mcp",
	"--no-skills",
	"--no-prompt-templates",
	"--no-context-files",
	"--offline",
	"--no-approve",
	"--extension", join(root, "test/support/workbench-test-entry.ts"),
	"--extension", join(root, "test/support/workbench-reload-probe.ts"),
], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });

let stdout = "";
let stderr = "";
const lines = [];
const waiters = new Map();
const timeout = setTimeout(() => child.kill("SIGKILL"), 300000);

function respond(id, predicate) {
	return new Promise((resolveWait, reject) => {
		const check = () => {
			for (const line of lines) {
				try {
					const value = JSON.parse(line);
					if (value.id === id && value.type === "response" && predicate(value)) {
						waiters.delete(id);
						resolveWait(value);
						return;
					}
				} catch {}
			}
		};
		waiters.set(id, { check, reject });
		check();
	});
}

child.stdout.on("data", (chunk) => {
	stdout += chunk;
	for (const line of stdout.split("\n")) {
		if (!line || lines.includes(line)) continue;
		lines.push(line);
		try {
			const value = JSON.parse(line);
			const waiter = waiters.get(value.id);
			waiter?.check();
		} catch {}
	}
});
child.stderr.on("data", (chunk) => { stderr += chunk; });
child.stdin.on("error", () => {});

function send(id, payload) {
	child.stdin.write(JSON.stringify({ id, ...payload }) + "\n");
}

const entries = () => {
	try {
		return readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
	} catch {
		return [];
	}
};

try {
	send("commands-before", { type: "get_commands" });
	const beforeCommands = await respond("commands-before", (value) => value.success === true);
	const beforeNames = beforeCommands.data.commands.map((command) => command.name);
	assert.ok(beforeNames.includes("workbench"), "patched package exposes /workbench while ordinary");
	assert.equal(beforeNames.includes("workbench-finish"), false, "workbench-finish stays gated until backend env is set");

	const startsBefore = entries().filter((entry) => entry.type === "session_start");
	assert.ok(startsBefore.some((entry) => entry.reason === "startup" && entry.backend === null));

	for (const mode of ["failure", "attach-failure"]) {
		send(mode, { type: "prompt", message: `/workbench-test ${mode}` });
		const response = await respond(mode, () => true);
		assert.equal(response.success, true);
		const record = entries().find((entry) => entry.type === "activation-test" && entry.mode === mode);
		assert.ok(record?.error, `${mode} must fail explicitly`);
		assert.equal(record.backend, null, `${mode} must not change backend selection`);
	}

	send("activate", { type: "prompt", message: "/workbench" });
	const activated = await respond("activate", (value) => value.type === "response");
	assert.equal(activated.success, true);
	assert.equal(activated.data.disposition, "handled");

	send("commands-after", { type: "get_commands" });
	const afterCommands = await respond("commands-after", (value) => value.success === true);
	const afterNames = afterCommands.data.commands.map((command) => command.name);
	assert.ok(afterNames.includes("workbench"));
	assert.ok(afterNames.includes("workbench-finish"), "hot start registers /workbench-finish in the running runtime");
	assert.equal(entries().some((entry) => entry.reason === "reload"), false, "hot start must not reload the session");

	// An explicit /reload keeps the opt-in and re-registers the finish surfaces from the env.
	send("reload", { type: "prompt", message: "/workbench-test reload" });
	assert.equal((await respond("reload", () => true)).success, true);
	const deadline = Date.now() + 120000;
	while (!entries().some((entry) => entry.reason === "reload" && entry.backend)) {
		if (Date.now() >= deadline) throw new Error(`Reload did not keep backend. Evidence: ${scratch}\n${stderr}`);
		await new Promise((resolveWait) => setTimeout(resolveWait, 50));
	}
	const reloadEntry = entries().find((entry) => entry.reason === "reload");
	assert.ok(reloadEntry.backend.endsWith("/native-host/backend.ts"));
	assert.ok(reloadEntry.tools.includes("workbench_finish"));
	assert.ok(reloadEntry.commands.includes("workbench-finish"));
	assert.equal(stdout.split("\n").some((line) => {
		try { return JSON.parse(line).type === "agent_start"; } catch { return false; }
	}), false, "activation must not start a parent model turn");
	assert.ok(readFileSync(herdrLog, "utf8").includes("pane-reload"), "activation probed stub Herdr");

	send("new-session", { type: "new_session" });
	assert.equal((await respond("new-session", () => true)).success, true);
	assert.ok(entries().some((entry) => entry.reason === "new" && entry.backend === null), "new session must not inherit activation");
	const { SessionManager } = await import(pathToFileURL(join(root, "native-host/node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js")).href);
	const fixture = SessionManager.create(cwd, join(scratch, "sessions"));
	fixture.appendMessage({ role: "user", content: "Offline resume fixture", timestamp: Date.now() });
	const savedSession = fixture.getSessionFile();
	assert.ok(savedSession);

	send("reactivate", { type: "prompt", message: "/workbench" });
	assert.equal((await respond("reactivate", () => true)).success, true);
	send("resume-session", { type: "switch_session", sessionPath: savedSession });
	assert.equal((await respond("resume-session", () => true)).success, true);
	assert.ok(entries().some((entry) => entry.reason === "resume" && entry.backend === null), "session switch must not inherit activation or registry");
	send("commands-resumed", { type: "get_commands" });
	const resumed = await respond("commands-resumed", () => true);
	assert.equal(resumed.data.commands.some((command) => command.name === "workbench-finish"), false);

	child.stdin.end();
	const { code, signal } = await new Promise((resolveWait, reject) => {
		child.on("error", reject);
		child.on("exit", (exitCode, exitSignal) => resolveWait({ code: exitCode, signal: exitSignal }));
	});
	clearTimeout(timeout);
	assert.equal(code, 0, `pi exited ${code ?? signal}. stderr=${stderr}`);
	writeFileSync(join(scratch, "stdout.jsonl"), stdout);
	writeFileSync(join(scratch, "stderr.log"), stderr);
	console.log(`PASS: workbench reload harness. Artifacts: ${scratch}`);
} catch (error) {
	clearTimeout(timeout);
	child.kill("SIGTERM");
	writeFileSync(join(scratch, "stdout.jsonl"), stdout);
	writeFileSync(join(scratch, "stderr.log"), stderr);
	console.error(`FAIL. Artifacts: ${scratch}`);
	console.error(stderr);
	throw error;
}
