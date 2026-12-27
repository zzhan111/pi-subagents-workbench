import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

assert.equal(process.env.PI_NATIVE_CURSOR_MATRIX, '1', 'Real Cursor calls and test-workspace writes require explicit authorization.');
const cases = ['writer', 'startup-stop', 'running-stop', 'blocking-stop', 'overlap-stop', 'timeout', 'cli-crash', 'scheduled', 'scheduled-overlap', 'scheduled-paused', 'scheduled-child-stop', 'scheduled-timeout', 'workflow-queued-stop', 'owner-loss', 'finish-barrier'];
const stage = process.argv[2]; assert.ok(cases.includes(stage), `Choose one matrix case: ${cases.join(', ')}`);
const root = new URL('../', import.meta.url).pathname;
mkdirSync(join(root, '.checkpoint'), { recursive: true });
const dir = mkdtempSync(join(root, '.checkpoint', `cursor-${stage}-`)), agent = join(dir, 'agent'), cwd = join(dir, 'workspace');
mkdirSync(join(agent, 'agents'), { recursive: true, mode: 0o700 }); mkdirSync(cwd);
for (const name of ['models.json', 'models-store.json', 'auth.json']) {
 const src = join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi/agent'), name);
 if (existsSync(src)) { copyFileSync(src, join(agent, name)); chmodSync(join(agent, name), 0o600); }
}
for (const name of ['cursor-agent', 'cursor-agent-writer']) copyFileSync(join(root, 'agents', name + '.md'), join(agent, 'agents', name + '.md'));
mkdirSync(join(agent, 'extensions/subagent'), { recursive: true });
writeFileSync(join(agent, 'extensions/subagent/config.json'), JSON.stringify({ asyncByDefault: true, defaultSubagentContext: 'fresh', maxSubagentSpawnsPerSession: 12, globalConcurrencyLimit: 3 }));
const config = join(dir, 'cursor-config'); mkdirSync(config, { mode: 0o700 });
const sourceConfig = join(process.env.CURSOR_CONFIG_DIR ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'cursor'), 'cli-config.json');
const machine = existsSync(sourceConfig) ? readFileSync(sourceConfig) : Buffer.from('{}');
const policy = JSON.parse(machine);
if (stage === 'writer') policy.permissions = { ...policy.permissions, allow: [...(policy.permissions?.allow ?? []), `Write(${join(cwd, 'value.txt')})`, `Write(${join(cwd, 'sum.cjs')})`, 'Shell(node verify.cjs)'] };
writeFileSync(join(config, 'cli-config.json'), JSON.stringify(policy), { mode: 0o600 });
const marker = 'CURSOR-MATRIX-' + randomUUID();
writeFileSync(join(cwd, 'value.txt'), 'before\n');
writeFileSync(join(cwd, 'verify.cjs'), `const assert=require('node:assert/strict');const fs=require('node:fs');assert.equal(require('./sum.cjs')(2,3),5);assert.equal(fs.readFileSync('value.txt','utf8'),'after\\n');console.log(${JSON.stringify(marker)});\n`);
const herdr = (...args) => { const d = JSON.parse(execFileSync('herdr', args, { encoding: 'utf8', timeout: 10000 })); assert.ok(!d.error, JSON.stringify(d)); return d.result; };
const inventory = () => herdr('pane', 'list').panes;
const before = inventory(), parent = before.find(p => p.pane_id === process.env.HERDR_PANE_ID); assert.ok(parent);
const evidence = join(dir, 'instances.jsonl'), controls = join(dir, 'controls.jsonl');
const jsonLines = file => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
const records = () => [...new Map(jsonLines(evidence).map(r => [r.invocation.instanceId, r])).values()];
const env = { ...process.env, PI_CODING_AGENT_DIR: agent, CURSOR_CONFIG_DIR: config, PI_SUBAGENT_LOCAL_BACKEND_MODULE: join(root, 'native-host/backend.ts'), PI_NATIVE_WORKBENCH_DIR: join(dir, 'registry'), PI_NATIVE_CHILD_EVIDENCE: evidence, PI_CURSOR_MATRIX_RESPONSES: controls, PI_OFFLINE: '1', PI_TELEMETRY: '0' };
for (const key of ['PI_SUBAGENT_CHILD', 'PI_SUBAGENTS_HERDR_BRIDGE', 'PI_ASYNC_NATIVE_RUNNER', 'PI_ASYNC_COMPILED_RUNNER']) delete env[key];
const proc = spawn(join(root, 'native-host/node_modules/.bin/pi'), ['--mode', 'rpc', '--tools', 'subagent,subagent_supervisor,workbench_finish', '--no-extensions', '--no-skills', '--no-context-files', '--no-prompt-templates', '--extension', join(root, 'index.ts'), '--extension', join(root, 'test/support/native-cursor-matrix.ts'), '--model', 'openai-codex/gpt-6.1-sol', '--session-dir', join(dir, 'sessions')], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
console.log('Evidence:', dir);
let exited = false, cards = 0, choice = 'Keep WORKBENCH MODE', buffer = '', monitorError;
proc.once('exit', () => { exited = true; }); proc.stdin.on('error', () => {});
const send = value => proc.stdin.write(JSON.stringify(value) + '\n');
proc.stdout.on('data', data => {
 appendFileSync(join(dir, 'stdout.jsonl'), data); buffer += data;
 let end; while ((end = buffer.indexOf('\n')) >= 0) {
  const line = buffer.slice(0, end); buffer = buffer.slice(end + 1); let e; try { e = JSON.parse(line); } catch { continue; }
  if (e.type === 'extension_ui_request' && e.method === 'select') {
   try { assert.equal(e.title, 'WORKBENCH MODE'); assert.ok(records().every(r => r.state === 'closed')); cards++; send({ type: 'extension_ui_response', id: e.id, value: choice }); }
   catch (error) { monitorError = error; }
  }
 }
});
proc.stderr.on('data', data => appendFileSync(join(dir, 'stderr.log'), data));
async function until(check, label, timeout = 180000) {
 const deadline = Date.now() + timeout;
 while (Date.now() < deadline) { if (monitorError) throw monitorError; const v = check(); if (v) return v; assert.equal(exited, false, `Parent exited during ${label}`); await new Promise(resolve => setTimeout(resolve, 150)); }
 throw new Error(`Timed out: ${label}`);
}
async function call(params, allowError = false) {
 const requestId = randomUUID(); send({ type: 'prompt', id: requestId, message: '/cursor-check ' + JSON.stringify({ requestId, params }) });
 const value = await until(() => jsonLines(controls).find(v => v.requestId === requestId), 'public bridge response');
 if (!allowError) assert.notEqual(value.response.isError, true, JSON.stringify(value.response)); return value.response.result;
}
const block = 'Call plugin-pi-supervisor-pi-supervisor contact_supervisor exactly once with reason need_decision and message MATRIX-WAIT. Stay blocked for its reply. Do not use any alternate route, shell, files or delegation. If replied, return the reply.';
const simple = `Return exactly ${marker}. No tools, files, shell or delegation.`;
async function launch(task = block, extra = {}) {
 const result = await call({ agent: 'cursor-agent', task, async: true, context: 'fresh', timeoutMs: 150000, ...extra });
 assert.ok(result.details?.asyncId, JSON.stringify(result)); return { id: result.details.asyncId, dir: result.details.asyncDir };
}
const state = run => existsSync(join(run.dir, 'status.json')) ? JSON.parse(readFileSync(join(run.dir, 'status.json'), 'utf8')) : undefined;
const terminal = run => { const s = state(run); return s && ['complete', 'failed', 'stopped', 'rejected', 'paused'].includes(s.state) ? s : undefined; };
const own = run => records().find(r => r.invocation.runId === run.id);
async function settled(run, expected) {
 const status = await until(() => terminal(run), 'terminal run ' + run.id);
 assert.ok(expected.includes(status.state), JSON.stringify(status));
 await until(() => !own(run) || own(run).state === 'closed', 'owned pane cleanup');
 return status;
}
async function blocked(run) {
 return await until(() => {
  assert.ok(!terminal(run), 'Run terminated before reaching blocking supervisor: ' + JSON.stringify(state(run)));
  const r = own(run); if (!r) return;
  const metadata = JSON.parse(readFileSync(r.invocation.supervisorOwnerPath, 'utf8'));
  const requests = join(metadata.channelDir, 'requests');
  const files = existsSync(requests) ? readdirSync(requests).filter(f => f.endsWith('.json')) : [];
  return files.length && existsSync(join(dirname(r.descriptorPath), 'thread.json')) ? r : undefined;
 }, 'actual blocking supervisor request');
}
async function stop(run) { await call({ action: 'stop', id: run.id }); return settled(run, ['stopped']); }
const script = task => `return runs.run('cursor', { agent: 'cursor-agent', label: 'Verify Cursor scheduled execution', task: ${JSON.stringify(task)} });`;
const subjects = ['native-host/cli-runner.ts', 'native-host/cli-launch.ts', 'native-host/cursor-policy.ts', 'native-host/codex-supervisor-mcp.mjs', 'src/intercom/native-supervisor-channel.ts', 'src/runs/foreground/subagent-executor.ts', 'src/runs/background/subagent-runner.ts', 'src/runs/shared/external-cli-contract.ts'];
const subjectSha256 = Object.fromEntries(subjects.map(name => [name, createHash('sha256').update(readFileSync(join(root, name))).digest('hex')]));
const checks = [];
try {
 await call({ action: 'list', capabilities: true });
 if (stage === 'writer') {
  const task = `Authorized writes are limited to value.txt and sum.cjs in this workspace. Use relative tool paths value.txt and sum.cjs; never invent or rewrite an absolute workspace path. Change value.txt to exactly after followed by newline. Create sum.cjs exporting function (a,b) returning a+b. Run exactly node verify.cjs and report its actual output. Do not edit verify.cjs, any configuration, or any other file. No delegation or other shell commands.`;
  const run = await launch(task, { agent: 'cursor-agent-writer' }); await settled(run, ['complete']);
  assert.equal(readFileSync(join(cwd, 'value.txt'), 'utf8'), 'after\n');
  const output = execFileSync(process.execPath, ['verify.cjs'], { cwd, encoding: 'utf8' }); assert.equal(output.trim(), marker);
  const native = JSON.parse(readFileSync(join(dirname(own(run).descriptorPath), 'result.json'), 'utf8'));
  const events = jsonLines(native.externalProcess.stdoutPath);
  assert.ok(events.some(e => e.type === 'tool_call' && e.subtype === 'completed' && e.tool_call?.shellToolCall?.result?.success));
  assert.ok(native.output.includes(marker));
  const stoppedAfterCompletion = await call({ action: 'stop', id: run.id }, true); assert.equal(stoppedAfterCompletion.isError, true); assert.equal(state(run).state, 'complete');
  checks.push({ run, output, changed: ['value.txt', 'sum.cjs'], completedRunUnchangedByStop: true });
 } else if (stage === 'startup-stop') {
  const run = await launch(); await stop(run); checks.push({ run, state: state(run).state });
 } else if (stage === 'running-stop') {
  const run = await launch(); await until(() => { const r = own(run); return r && existsSync(join(dirname(r.descriptorPath), 'thread.json')); }, 'real CLI init'); await stop(run); checks.push({ run });
 } else if (stage === 'blocking-stop') {
  const run = await launch(); await blocked(run); await stop(run); checks.push({ run });
 } else if (stage === 'overlap-stop') {
  const first = await launch(), second = await launch(); await Promise.all([blocked(first), blocked(second)]);
  assert.notEqual(own(first).pane.pane_id, own(second).pane.pane_id); assert.notEqual(own(first).invocation.instanceId, own(second).invocation.instanceId);
  await stop(first); assert.equal(state(second).state, 'running'); assert.notEqual(own(second).state, 'closed'); assert.doesNotThrow(() => process.kill(own(second).pid, 0)); await stop(second); checks.push({ first, second });
 } else if (stage === 'timeout') {
  const run = await launch(block, { timeoutMs: 55000 }); await blocked(run); const s = await settled(run, ['failed']); assert.ok(JSON.stringify(s).match(/timed.?out|timeout/i)); checks.push({ run });
 } else if (stage === 'cli-crash') {
  const run = await launch(); await blocked(run); const r = own(run), processData = JSON.parse(readFileSync(join(dirname(r.descriptorPath), 'process.json'), 'utf8'));
  process.kill(processData.pid, 'SIGKILL'); await settled(run, ['failed']); checks.push({ run, killedCliPid: processData.pid });
 } else if (stage.startsWith('scheduled')) {
  const id = 'cursor-matrix-' + randomUUID();
  const created = await call({ action: 'schedule.create', id, name: stage, ...(stage === 'scheduled-overlap' ? { every: '1m' } : { at: '+10s' }), workflowScript: script(['scheduled', 'scheduled-paused'].includes(stage) ? simple : block), cwd, timeoutMs: stage === 'scheduled-timeout' ? 55000 : 150000, sessionOnly: true });
  assert.equal(created.details.schedules.records[0].id, id);
  if (stage === 'scheduled-paused') {
   await call({ action: 'schedule.pause', id }); await new Promise(resolve => setTimeout(resolve, 12000));
   const h = await call({ action: 'schedule.history', id }); assert.equal(h.details.schedules.runs.length, 0); assert.equal(records().length, 0); checks.push({ pausedNoFire: true });
   await call({ action: 'schedule.resume', id });
  }
  {
   if (stage === 'scheduled-overlap') await call({ action: 'schedule.run', id });
   const history = await until(() => {
    const files = [];
    function scan(dir) { if (!existsSync(dir)) return; for (const e of readdirSync(dir, { withFileTypes: true })) { const p = join(dir, e.name); if (e.isDirectory()) scan(p); else if (e.name.endsWith('.json')) { try { const v = JSON.parse(readFileSync(p)); if (v.scheduleId === id && v.asyncDir) files.push(v); } catch {} } } }
    scan(join(cwd, '.pi')); scan(join(agent, 'schedules')); return files[0];
   }, 'scheduled async launch');
   const run = { id: history.asyncId, dir: history.asyncDir };
   if (stage === 'scheduled-overlap') {
    await until(() => records().length === 1, 'scheduled native child');
    const active = records()[0]; await blocked({ id: active.invocation.runId, dir: dirname(dirname(active.descriptorPath)) });
    const second = await call({ action: 'schedule.run', id }); assert.equal(second.details.schedules.runs[0].state, 'skipped');
    await call({ action: 'schedule.pause', id }); assert.ok(!terminal(run)); await stop(run);
   } else if (stage === 'scheduled-child-stop' || stage === 'scheduled-timeout') {
    await until(() => records().length === 1, 'scheduled cancellation child'); const child = records()[0];
    const nested = { id: child.invocation.runId, dir: dirname(dirname(child.descriptorPath)) }; await blocked(nested);
    if (stage === 'scheduled-child-stop') await call({ action: 'stop', id: run.id, childId: 'cursor' });
    await settled(run, stage === 'scheduled-child-stop' ? ['complete'] : ['failed']); await settled(nested, ['stopped', 'failed']);
    if (stage === 'scheduled-child-stop') assert.equal(state(run).workflow.value.stopped, true, 'Script completion must preserve the explicitly stopped child outcome.');
    assert.match(JSON.stringify(state(run)), stage === 'scheduled-timeout' ? /timeout|timed.?out/i : /stop/i);
   } else {
    await settled(run, ['complete']); assert.equal(records().length, 1); assert.equal(records()[0].kind, 'cursor-cli');
    const native = JSON.parse(readFileSync(join(dirname(records()[0].descriptorPath), 'result.json'), 'utf8')); assert.ok(native.output.includes(marker));
   }
   const h = await call({ action: 'schedule.history', id }); checks.push({ run, history: h.details.schedules });
  }
  await call({ action: 'schedule.delete', id });
 } else if (stage === 'workflow-queued-stop') {
  const result = await call({ workflowScript: `return runs.all([{key:'first',agent:'cursor-agent',label:'Block first Cursor',task:${JSON.stringify(block)}},{key:'queued',agent:'cursor-agent',label:'Cancel queued Cursor',task:${JSON.stringify(simple)}}]);`, async: true, globalConcurrencyLimit: 1, cwd, timeoutMs: 150000 });
  const run = { id: result.details.asyncId, dir: result.details.asyncDir }; assert.ok(run.id);
  await until(() => records().length === 1, 'first workflow child'); const first = records()[0];
  await blocked({ id: first.invocation.runId, dir: dirname(dirname(first.descriptorPath)) });
  await stop(run); await until(() => records().every(r => r.state === 'closed'), 'queued workflow cleanup');
  assert.equal(records().length, 1, 'Queued child must never allocate after cancellation.'); checks.push({ run, cancelledQueuedChild: true });
 } else if (stage === 'owner-loss') {
  const run = await launch(); const record = await blocked(run); const descriptor = JSON.parse(readFileSync(record.descriptorPath, 'utf8'));
  process.kill(descriptor.parentPid, 'SIGKILL');
  await until(() => !existsSync(`/proc/${record.pid}`) && !existsSync(`/proc/${JSON.parse(readFileSync(join(dirname(record.descriptorPath), 'process.json'), 'utf8')).pid}`), 'host and CLI exit after async worker loss', 20000);
  await until(() => terminal(run), 'owner-loss terminal failure'); assert.equal(state(run).state, 'failed');
  assert.ok(inventory().some(p => p.pane_id === record.pane.pane_id && p.terminal_id === record.pane.terminal_id), 'Unknown owner settlement must retain the exact pane.');
  checks.push({ run, workerPid: descriptor.parentPid, failClosedRetention: true, recovery: 'Explicit test-owned idle-shell recovery, not automatic cleanup.' });
  const savedRegistry = process.env.PI_NATIVE_WORKBENCH_DIR, savedEvidence = process.env.PI_NATIVE_CHILD_EVIDENCE;
  try {
   process.env.PI_NATIVE_WORKBENCH_DIR = join(dir, 'registry'); process.env.PI_NATIVE_CHILD_EVIDENCE = evidence;
   const { closeOwned } = await import('../native-host/pane-owner.ts'); await closeOwned(record);
  } finally {
   for (const [key, value] of [['PI_NATIVE_WORKBENCH_DIR', savedRegistry], ['PI_NATIVE_CHILD_EVIDENCE', savedEvidence]]) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
 } else if (stage === 'finish-barrier') {
  const run = await launch(); await blocked(run); send({ type: 'prompt', id: 'finish-active', message: '/workbench-finish' });
  await new Promise(resolve => setTimeout(resolve, 1500)); assert.equal(cards, 0); await stop(run); await until(() => cards === 1, 'finish after cancel');
  const fresh = await launch(simple); await settled(fresh, ['complete']); assert.notEqual(own(run).pane.pane_id, own(fresh).pane.pane_id);
  choice = 'Disable WORKBENCH MODE'; send({ type: 'prompt', id: 'finish-disable', message: '/workbench-finish' }); await until(() => cards === 2, 'Disable mode card');
  const count = records().length;
  const requestId = randomUUID(); send({ type: 'prompt', id: requestId, message: '/cursor-check ' + JSON.stringify({ requestId, params: { agent: 'cursor-agent', task: simple, async: true, context: 'fresh' } }) });
  const denied = await until(() => jsonLines(controls).find(v => v.requestId === requestId), 'Disable admission rejection'); assert.match(JSON.stringify(denied), /disabled/i); assert.equal(records().length, count); checks.push({ run, fresh, cards });
 }
 await until(() => records().every(r => r.state === 'closed'), 'all native child cleanup');
 for (const r of records()) {
  assert.equal(r.state, 'closed'); assert.ok(!inventory().some(p => p.pane_id === r.pane.pane_id || p.terminal_id === r.pane.terminal_id));
  for (const pid of [r.pid, r.shellPid, r.cliPid].filter(Boolean)) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
 }
 assert.equal(readFileSync(sourceConfig).equals(machine), true, 'Machine Cursor configuration changed.');
 for (const p of before) assert.ok(inventory().some(q => p.pane_id === q.pane_id && p.terminal_id === q.terminal_id));
 writeFileSync(join(dir, 'PASS.json'), JSON.stringify({ stage, marker, checks, subjectSha256, records: records(), cards, scope: 'Real Cursor CLI through normal public subagent bridge; command-driven parent, not parent-model decision proof.' }, null, 2));
 console.log('PASS:', stage);
} catch (error) { writeFileSync(join(dir, 'FAIL.txt'), error.stack ?? String(error)); throw error; }
finally {
 for (const r of records().filter(r => r.state !== 'closed')) {
  try { await call({ action: 'stop', id: r.invocation.runId }); await until(() => records().find(v => v.invocation.instanceId === r.invocation.instanceId)?.state === 'closed', 'failure cleanup', 20000); } catch (error) { appendFileSync(join(dir, 'cleanup-errors.txt'), String(error) + '\n'); }
 }
 proc.stdin.end(); if (!exited) proc.kill('SIGTERM');
 await new Promise(resolve => { if (exited) return resolve(); proc.once('exit', resolve); });
 writeFileSync(join(dir, 'after.json'), JSON.stringify(inventory()));
}
