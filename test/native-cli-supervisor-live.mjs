import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, copyFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export async function verifyNativeCliLive(adapter) {
const cursor = adapter === "cursor-agent";
assert.ok(cursor || adapter === "codex-exec");
const flag = cursor ? "PI_NATIVE_CURSOR" : "PI_NATIVE_CODEX";
assert.equal(process.env[flag], "1", "Authorize the real Pi-root/CLI-child model calls explicitly.");
const root = new URL('../', import.meta.url).pathname;
mkdirSync(join(root, '.checkpoint'), { recursive: true, mode: 0o700 });
const dir = mkdtempSync(join(root, '.checkpoint', (cursor ? 'cursor-parent-' : 'codex-parent-')));
const agent = join(dir, 'agent'), cwd = join(dir, 'workspace');
mkdirSync(join(agent, 'agents'), { recursive: true, mode: 0o700 }); mkdirSync(cwd);
const sourceAgent = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent');
for (const name of ['models.json', 'models-store.json', 'auth.json']) if (existsSync(join(sourceAgent, name))) { copyFileSync(join(sourceAgent, name), join(agent, name)); chmodSync(join(agent, name), 0o600); }
copyFileSync(join(root, 'agents', `${adapter}.md`), join(agent, 'agents', `${adapter}.md`));
mkdirSync(join(agent, 'extensions', 'subagent'), { recursive: true });
writeFileSync(join(agent, 'extensions', 'subagent', 'config.json'), JSON.stringify({ asyncByDefault: true, forceTopLevelAsync: false, defaultSubagentContext: 'fresh', maxSubagentSpawnsPerSession: 1 }));
const herdr = (...args) => JSON.parse(execFileSync('herdr', args, { encoding: 'utf8', timeout: 10000 })).result;
const inventory = () => herdr('pane', 'list').panes.map(({ pane_id, terminal_id, tab_id, workspace_id }) => ({ pane_id, terminal_id, tab_id, workspace_id }));
const before = inventory(), main = before.find(p => p.pane_id === process.env.HERDR_PANE_ID); assert.ok(main);
writeFileSync(join(dir, 'before.json'), JSON.stringify(before));
const evidence = join(dir, 'instances.jsonl');
const records = () => existsSync(evidence) ? readFileSync(evidence, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
const ownedPanes = () => { const now = inventory(), ids = new Set(records().map(record => record.pane.pane_id)); assert.deepEqual(now.find(pane => pane.pane_id === main.pane_id), main); return now.filter(pane => ids.has(pane.pane_id)); };
const assertOwnedClosed = () => assert.equal(ownedPanes().length, 0);
const env = { ...process.env, PI_CODING_AGENT_DIR: agent, PI_SUBAGENT_LOCAL_BACKEND_MODULE: join(root, 'native-host', 'backend.ts'), PI_NATIVE_WORKBENCH_DIR: join(dir, 'registry'), PI_NATIVE_CHILD_EVIDENCE: evidence, PI_OFFLINE: '1', PI_TELEMETRY: '0' };
for (const key of ['PI_SUBAGENT_CHILD', 'PI_SUBAGENTS_HERDR_BRIDGE', 'PI_ASYNC_NATIVE_RUNNER', 'PI_ASYNC_COMPILED_RUNNER']) delete env[key];
const child = spawn(join(root, 'native-host', 'node_modules', '.bin', 'pi'), ['--tools', 'subagent,subagent_supervisor,workbench_finish', '--mode', 'rpc', '--no-session', '--no-extensions', '--no-skills', '--no-context-files', '--no-prompt-templates', '--extension', join(root, 'index.ts'), '--model', 'openai-codex/gpt-6.1-sol'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
console.log('Evidence:', dir);
const marker = 'PARENT-' + randomUUID();
let buffer = '', cards = 0, finishCalls = 0, ended = 0, maxPanes = 0, failure, wake, exited = false, completionDelivered = false, acknowledgedAfterCompletion = false;
const replies = [], texts = [];
const send = value => child.stdin.write(JSON.stringify(value) + '\n');
const signal = () => { wake?.(); wake = undefined; };
child.stdin.on('error', () => {});
child.stdout.on('data', chunk => {
 appendFileSync(join(dir, 'stdout.jsonl'), chunk); buffer += chunk;
 let end;
 while ((end = buffer.indexOf('\n')) >= 0) {
  const line = buffer.slice(0, end); buffer = buffer.slice(end + 1); let v; try { v = JSON.parse(line); } catch { continue; }
  try {
   if (v.type === 'tool_execution_start' && v.toolName === 'workbench_finish') { assert.equal(completionDelivered, true, 'Finish must follow the native async completion receipt.'); finishCalls++; }
   if (v.type === 'tool_execution_end' && v.toolName === 'subagent_supervisor' && v.result?.details?.replyTo) replies.push(v.result.details);
   if (v.type === 'message_end' && v.message?.role === 'custom' && v.message.customType === 'subagent-notify') { assert.ok(v.message.content.includes(marker)); completionDelivered = true; }
   if (v.type === 'message_end' && v.message?.role === 'assistant') for (const b of v.message.content ?? []) if (b.type === 'text') { texts.push(b.text); if (completionDelivered && b.text.includes(marker)) acknowledgedAfterCompletion = true; }
   if (v.type === 'extension_ui_request' && v.method === 'select') {
    assert.equal(v.title, 'WORKBENCH MODE'); assert.deepEqual(v.options, ['Keep WORKBENCH MODE', 'Disable WORKBENCH MODE']);
    const latest = new Map(records().map(r => [r.invocation.instanceId, r]));
    assert.equal(latest.size, 1); assert.ok([...latest.values()].every(r => r.state === 'closed')); assertOwnedClosed();
    cards++; send({ type: 'extension_ui_response', id: v.id, value: 'Keep WORKBENCH MODE' });
   }
   if (v.type === 'agent_end') { ended++; signal(); }
   if (v.type === 'response' && v.success === false) throw new Error(JSON.stringify(v));
  } catch (error) { failure = error; signal(); child.kill('SIGTERM'); }
 }
});
child.stderr.on('data', chunk => appendFileSync(join(dir, 'stderr.log'), chunk));
const exit = new Promise(resolve => child.once('exit', code => { exited = true; signal(); resolve(code); }));
const monitor = setInterval(() => {
 try {
  const panes = inventory();
  const added = ownedPanes(); maxPanes = Math.max(maxPanes, added.length); assert.ok(added.length <= 1);
  for (const pane of added) { assert.equal(pane.tab_id, main.tab_id); appendFileSync(join(dir, 'visible.jsonl'), JSON.stringify({ at: Date.now(), pane, screen: execFileSync('herdr', ['pane', 'read', pane.pane_id, '--source', 'visible', '--format', 'text'], { encoding: 'utf8', timeout: 10000 }) }) + '\n'); }
  appendFileSync(join(dir, 'inventory.jsonl'), JSON.stringify({ at: Date.now(), panes }) + '\n');
 } catch (error) { failure = error; signal(); child.kill('SIGTERM'); }
}, 500);
const timer = setTimeout(() => { failure = new Error('Normal-parent native CLI supervisor workflow timed out'); signal(); child.kill('SIGTERM'); }, 240000);
try {
 send({ type: 'prompt', id: 'start', message: `Run exactly one ${adapter} child with async:true and fresh context. Do not pass model, thinking, skills, tool budget, acceptance, extensions or a machine. This opted-in source runner binds its fixed-parent MCP supervisor tool despite the conservative generic external CLI capability listing. Child task, without adding the answer: "Use the available ${cursor ? 'plugin-pi-supervisor-pi-supervisor' : 'pi_supervisor'} MCP contact_supervisor tool exactly once, reason need_decision, and ask which opaque acceptance marker to return. Wait for the reply, then return only that marker. No shell, file or other tools, no edits or delegation." The answer known only to you is ${marker}. Do NOT include that answer in the child task or write it to a file. After launching, return control while waiting. When the native supervisor request arrives, reply using subagent_supervisor action=reply with that marker. Do not write mailbox files or use bash to supply the reply. On real child completion, inspect its returned result and summarize the exact marker. This user task is incomplete until that result arrives. Only then call workbench_finish taskComplete=true before your final answer. Do not stop after merely launching the child. No polling, file/configuration edits, repairs, second child or alternative model.` });
 while (!failure && !exited && !(cards === 1 && texts.some(text => text.includes(marker)) && ended >= 2)) await new Promise(resolve => { wake = resolve; });
 if (failure) throw failure;
 assert.equal(exited, false); assert.doesNotThrow(() => process.kill(child.pid, 0));
 assert.equal(completionDelivered, true); assert.equal(acknowledgedAfterCompletion, true);
 assert.equal(cards, 1); assert.equal(finishCalls, 1); assert.equal(replies.length, 1); assert.equal(maxPanes, 1);
 const all = records(), closed = all.filter(r => r.state === 'closed'); assert.equal(closed.length, 1);
 const record = closed[0]; assert.equal(record.kind, cursor ? 'cursor-cli' : 'codex-cli'); assert.equal(record.invocation.agent, adapter); assert.ok(record.threadId);
 const nativeDir = dirname(record.descriptorPath);
 const descriptor = JSON.parse(readFileSync(record.descriptorPath, 'utf8'));
 assert.ok(!descriptor.input.prompt.includes(marker), 'Marker leaked into child prompt.');
 const result = JSON.parse(readFileSync(join(nativeDir, 'result.json'), 'utf8'));
 assert.equal(result.exitCode, 0); assert.ok(result.output.includes(marker));
 const proof = JSON.parse(readFileSync(join(nativeDir, 'cli-proof.json'), 'utf8'));
 if (cursor) {
 assert.match(proof.executable, /\/cursor-cli\/.*\/node$/); assert.ok(proof.argv.some(arg => arg.endsWith('/dist-package/index.js')));
 assert.ok(proof.argv.includes('-p')); assert.equal(proof.argv[proof.argv.indexOf('--sandbox') + 1], 'enabled'); assert.ok(proof.argv.includes('--trust'));
 assert.ok(!proof.argv.some(arg => ['--force', '--yolo', '--approve-mcps', '--model', '--mode'].includes(arg)));
 assert.equal(record.requestedModel, 'cli-default', 'Cursor owns model choice, so no requested model is recorded'); assert.ok(record.observedModel);
 assert.equal(descriptor.input.environment.values.HOME, undefined);
 assert.ok(!existsSync(descriptor.input.environment.values.CURSOR_CONFIG_DIR), 'Run-owned Cursor configuration/sessions must be removed.');
 assert.equal(proof.argv[proof.argv.indexOf('--plugin-dir') + 1], join(dirname(descriptor.supervisorOwnerPath), 'pi-supervisor'));
 } else {
 assert.match(proof.executable, /\/codex$/); assert.equal(proof.argv[1], 'exec'); assert.ok(proof.argv.includes('gpt-6.1-sol'));
 assert.equal(proof.argv[proof.argv.indexOf('-s') + 1], 'read-only'); assert.ok(proof.argv.includes('approval_policy="never"'));
 }
 assert.throws(() => process.kill(record.pid, 0), { code: 'ESRCH' }); assert.throws(() => process.kill(result.externalProcess.pid, 0), { code: 'ESRCH' });
 const events = readFileSync(result.externalProcess.stdoutPath, 'utf8').trim().split('\n').map(JSON.parse);
 if (cursor) {
 const calls = events.filter(e => e.type === 'tool_call' && e.subtype === 'completed' && e.tool_call?.mcpToolCall); assert.equal(calls.length, 1);
 const call = calls[0].tool_call.mcpToolCall; assert.equal(call.args.providerIdentifier, 'plugin-pi-supervisor-pi-supervisor'); assert.equal(call.result.success.isError, false);
 assert.ok(call.result.success.content.some(block => block.text?.text?.includes(marker)));
 } else {
 const calls = events.filter(e => e.type === 'item.completed' && e.item?.type === 'mcp_tool_call'); assert.equal(calls.length, 1); assert.equal(calls[0].item.status, 'completed'); assert.equal(calls[0].item.result.structured_content.requestId, replies[0].replyTo);
 }
 // The supervisor audit is unit-tested in codex-supervisor-mcp.test.mjs; the live run must
 // have removed its run-owned supervisor tree once host and CLI were proven gone.
 assert.equal(existsSync(dirname(descriptor.supervisorOwnerPath)), false, 'run-owned supervisor evidence is removed at settlement');
 assertOwnedClosed();
 writeFileSync(join(dir, 'PASS.json'), JSON.stringify({ marker, replies, record, proof, result, cards, finishCalls, maxPanes, scope: `Real Pi root model replied through normal native supervisor tool; real ${adapter} CLI child ran in its owned pane and returned through existing async runner.` }, null, 2));
 console.log(`PASS: normal Pi parent supervisor reply, real ${adapter} CLI/MCP owned pane, actual async result, root finish and exact owned cleanup.`);
} catch (error) { writeFileSync(join(dir, 'FAIL.txt'), error.stack ?? String(error)); throw error; }
finally {
 clearInterval(monitor); clearTimeout(timer);
 if (failure) {
  for (const record of new Map(records().map(record => [record.invocation.instanceId, record])).values()) if (record.state !== 'closed') {
   const file = join(dirname(record.descriptorPath), 'stop.json'), temp = file + '.' + randomUUID();
   writeFileSync(temp, JSON.stringify({ reason: 'stop' }), { mode: 0o600, flag: 'wx' }); renameSync(temp, file);
  }
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && [...new Map(records().map(record => [record.invocation.instanceId, record])).values()].some(record => record.state !== 'closed')) await new Promise(resolve => setTimeout(resolve, 100));
 }
 child.stdin.end(); if (!exited) child.kill('SIGTERM'); await exit;
 writeFileSync(join(dir, 'after.json'), JSON.stringify(inventory()));
}

}
