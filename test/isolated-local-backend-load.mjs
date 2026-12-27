import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = mkdtempSync(join(tmpdir(), "pi-local-backend-load-"));
const agentDir = join(scratch, "agent");
const cwd = join(scratch, "workspace");
mkdirSync(join(agentDir, "agents"), { recursive: true });
mkdirSync(join(agentDir, "extensions", "subagent"), { recursive: true });
mkdirSync(cwd);
const pstack = process.env.PSTACK_PACKAGE_ROOT ?? join(root, "verification-tools/node_modules/@mccune1224/pi-pstack");
copyFileSync(join(pstack, "agents", "poteto-agent.md"), join(agentDir, "agents", "poteto-agent.md"));
copyFileSync(join(root, "agents", "reviewer.md"), join(agentDir, "agents", "reviewer.md"));
writeFileSync(join(agentDir, "extensions", "subagent", "config.json"), JSON.stringify({
	asyncByDefault: false, forceTopLevelAsync: false, defaultSubagentContext: "fresh", maxSubagentDepth: 3,
	maxSubagentSpawnsPerSession: 8,
}));
const env = { ...process.env };
for (const key of Object.keys(env)) if (/^(HERDR_|PI_SUBAGENT_|PI_INTERCOM_)/u.test(key)) delete env[key];
Object.assign(env, {
	PI_CODING_AGENT_DIR: agentDir,
	PI_OFFLINE: "1", PI_TELEMETRY: "0",
	PI_SUBAGENT_LOCAL_BACKEND_MODULE: join(root, "test", "support", "reject-native-backend.mjs"),
	PI_LOCAL_BACKEND_PROBE_LOG: join(scratch, "admissions.jsonl"),
	PI_LOCAL_BACKEND_PROBE_RESPONSES: join(scratch, "responses.jsonl"),
	TMPDIR: scratch,
});
const child = spawn(process.env.PI_BIN ?? "pi", [
	"--mode", "rpc", "--model", "openai-codex/gpt-6.1-sol", "--no-session", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-context-files", "--offline", "--no-approve",
	"--extension", join(root, "index.ts"), "--extension", join(root, "test", "support", "local-backend-probe-extension.ts"),
], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
let stdout = "", stderr = "";
let commandCompleted = false;
let commandResponse;
const coldStartupAndProbeTimeout = setTimeout(() => child.kill("SIGTERM"), 180000);
child.stdout.on("data", (chunk) => {
	stdout += chunk;
	for (const line of stdout.split("\n")) {
		try {
			const value = JSON.parse(line);
			if (value.id === "probe" && value.type === "response") {
				commandCompleted = true;
				commandResponse = value;
				child.stdin.end();
			}
		} catch {}
	}
});
child.stderr.on("data", (chunk) => { stderr += chunk; });
child.stdin.on("error", () => {});
child.stdin.write(JSON.stringify({ id: "probe", type: "prompt", message: "/local-backend-probe" }) + "\n");
const { code, signal } = await new Promise((resolve, reject) => {
	child.on("error", reject);
	child.on("exit", (code, signal) => resolve({ code, signal }));
});
clearTimeout(coldStartupAndProbeTimeout);
writeFileSync(join(scratch, "stdout.jsonl"), stdout);
writeFileSync(join(scratch, "stderr.log"), stderr);
console.log(`Artifacts: ${scratch}`);
console.log(`Host PID: ${child.pid}; exit: ${code ?? signal}; command completed: ${commandCompleted}`);
if (stderr) console.log(stderr);
const admissions = existsSync(env.PI_LOCAL_BACKEND_PROBE_LOG) ? readFileSync(env.PI_LOCAL_BACKEND_PROBE_LOG, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
const responses = existsSync(env.PI_LOCAL_BACKEND_PROBE_RESPONSES) ? readFileSync(env.PI_LOCAL_BACKEND_PROBE_RESPONSES, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
console.log(JSON.stringify({ admissions, responses }, null, 2));
assert.equal(code, 0);
assert.equal(commandCompleted, true);
assert.equal(commandResponse.success, true);
assert.equal(commandResponse.data.disposition, "handled");
assert.equal(stdout.split("\n").some((line) => { try { return JSON.parse(line).type === "agent_start"; } catch { return false; } }), false, "the host must not start parent model work");
assert.equal(admissions.length, 3, "real package must reach backend admission for every configured native leaf");
assert.deepEqual(admissions.map((entry) => entry.invocation.agent), ["poteto-agent", "poteto-agent", "reviewer"]);
assert.equal(new Set(admissions.map((entry) => entry.invocation.instanceId)).size, 3);
for (const entry of admissions) {
	assert.match(entry.model, /^openai-codex\/gpt-6\.1-sol(?::high)?$/u);
	assert.equal(entry.hasParentProviders, true);
	assert.equal(entry.hasSystemPolicy, true);
	assert.ok(entry.tools.includes(entry.invocation.agent === "poteto-agent" ? "subagent" : "contact_supervisor"));
	assert.ok(entry.hooks.length > 0);
}
assert.equal(responses.length, 3);
for (const response of responses) {
	assert.equal(response.status, "failed");
	assert.match(response.error, /NATIVE_BACKEND_PREFLIGHT_SENTINEL/u);
	assert.equal(response.usage?.turns, 0);
}
console.log("PASS: real Pi loaded the source fork; native delegation preserved configured tools/model and failed at backend admission before execution.");
