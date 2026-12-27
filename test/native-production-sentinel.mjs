import { homedir } from "node:os";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

if (process.env.PI_NATIVE_SENTINEL !== "1") throw new Error("Set PI_NATIVE_SENTINEL=1 to authorize the single tiny Codex sentinel.");
const root = resolve(import.meta.dirname, "..");
const scratch = mkdtempSync(join(root, ".checkpoint", "production-v5-"));
const agentDir = join(scratch, "agent");
const cwd = join(scratch, "workspace");
mkdirSync(join(agentDir, "agents"), { recursive: true });
mkdirSync(join(agentDir, "extensions", "subagent"), { recursive: true });
mkdirSync(cwd);
const sourceAgentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
for (const name of ["models.json", "models-store.json", "auth.json"]) if (existsSync(join(sourceAgentDir, name))) copyFileSync(join(sourceAgentDir, name), join(agentDir, name));
copyFileSync(join(process.env.PSTACK_PACKAGE_ROOT ?? join(root, "verification-tools/node_modules/@mccune1224/pi-pstack"), "agents", "poteto-agent.md"), join(agentDir, "agents", "poteto-agent.md"));
writeFileSync(join(agentDir, "extensions", "subagent", "config.json"), JSON.stringify({ asyncByDefault: false, forceTopLevelAsync: false, defaultSubagentContext: "fresh", maxSubagentDepth: 3, maxSubagentSpawnsPerSession: 4 }));
const inventory = () => JSON.parse(execFileSync("herdr", ["pane", "list"], { encoding: "utf8" })).result.panes.map(({ pane_id, terminal_id, tab_id, workspace_id, focused }) => ({ pane_id, terminal_id, tab_id, workspace_id, focused }));
const before = inventory();
writeFileSync(join(scratch, "before.json"), JSON.stringify(before, null, 2));
const env = { ...process.env };
for (const key of Object.keys(env)) if (/^(PI_SUBAGENT_|PI_INTERCOM_)/u.test(key)) delete env[key];
Object.assign(env, {
	PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_TELEMETRY: "0",
	PI_SUBAGENT_LOCAL_BACKEND_MODULE: join(root, "native-host", "backend.ts"),
	PI_NATIVE_CHILD_EVIDENCE: join(scratch, "instances.jsonl"),
	PI_NATIVE_SENTINEL_RESPONSE: join(scratch, "response.jsonl"),
});
const child = spawn(process.env.PI_BIN ?? "pi", ["--mode", "rpc", "--model", "openai-codex/gpt-6.1-sol", "--no-session", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-context-files", "--offline", "--no-approve", "--extension", join(root, "index.ts"), "--extension", join(root, "test/support/native-production-sentinel.ts")], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
let stdout = "", stderr = "";
const timer = setTimeout(() => child.kill("SIGTERM"), 200000);
child.stdout.on("data", (chunk) => {
	stdout += chunk;
	for (const line of stdout.split("\n")) {
		try { const value = JSON.parse(line); if (value.id === "sentinel" && value.type === "response") child.stdin.end(); } catch {}
	}
});
child.stderr.on("data", (chunk) => { stderr += chunk; });
child.stdin.on("error", () => {});
child.stdin.write(JSON.stringify({ id: "sentinel", type: "prompt", message: "/native-production-sentinel" }) + "\n");
const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
clearTimeout(timer);
writeFileSync(join(scratch, "stdout.jsonl"), stdout);
writeFileSync(join(scratch, "stderr.log"), stderr);
const after = inventory();
writeFileSync(join(scratch, "after.json"), JSON.stringify(after, null, 2));
console.log(`Evidence: ${scratch}`);
console.log(`Owner PID: ${child.pid}, exit: ${code}`);
console.log(stderr);
assert.equal(code, 0);
const { parentSessionId, response } = JSON.parse(readFileSync(env.PI_NATIVE_SENTINEL_RESPONSE, "utf8").trim());
console.log(JSON.stringify(response, null, 2));
assert.equal(response.status, "completed");
assert.match(response.output ?? response.text ?? JSON.stringify(response), /NATIVE_PRODUCTION_SENTINEL/u);
assert.ok(response.usage?.turns > 0);
const records = readFileSync(env.PI_NATIVE_CHILD_EVIDENCE, "utf8").trim().split("\n").map(JSON.parse);
const ready = records.filter(({ state }) => state === "ready");
assert.equal(ready.length, 1);
assert.equal(ready[0].invocation.parentSessionId, parentSessionId);
assert.equal(ready[0].invocation.agent, "poteto-agent");
assert.equal(records.at(-1).state, "closed");
assert.throws(() => process.kill(ready[0].pid, 0), { code: "ESRCH" });
assert.equal(existsSync(ready[0].descriptorPath), false);
assert.deepEqual(after, before);
writeFileSync(join(scratch, "PASS.json"), JSON.stringify({ parentSessionId, ready: ready[0], response }, null, 2));
console.log("PASS: one original-role production native sentinel, acknowledged settlement, exact host exit and pane cleanup.");
