import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { peerPaths } from '../native-host/peer-paths.mjs';
process.env.JITI_ALIAS = JSON.stringify(peerPaths);
process.env.PI_ASYNC_NATIVE_RUNNER = '1';
await import('../runner-peer-preload.mjs');
const { bindNativeCliSupervisor, nativeCliBackendEnabled } = await import('../native-host/cli-launch.ts');
const { resolveCodexExecLaunch, CODEX_NATIVE_DEFAULT_MODEL } = await import('../src/runs/shared/codex-exec-adapter.ts');
const { resolveExternalCliRunnerStatus, normalizeExternalCliRunnerStatus, externalCliReceiptMetadata, describeNativeCliSupervisor } = await import('../src/runs/shared/external-cli-contract.ts');
const dir = fs.mkdtempSync(path.join(tmpdir(), 'pi-codex-contract-'));
const saved = { module: process.env.PI_SUBAGENT_LOCAL_BACKEND_MODULE, registry: process.env.PI_NATIVE_WORKBENCH_DIR };
try {
 delete process.env.PI_NATIVE_WORKBENCH_DIR; delete process.env.PI_SUBAGENT_LOCAL_BACKEND_MODULE;
 assert.equal(nativeCliBackendEnabled(), false);
 process.env.PI_NATIVE_WORKBENCH_DIR = dir; process.env.PI_SUBAGENT_LOCAL_BACKEND_MODULE = '/some/other/backend.ts';
 assert.equal(nativeCliBackendEnabled(), false);
 process.env.PI_SUBAGENT_LOCAL_BACKEND_MODULE = fileURLToPath(new URL('../native-host/backend.ts', import.meta.url));
 assert.equal(nativeCliBackendEnabled(), true);
 const { createCodexExecJsonlParser } = await import('../src/runs/shared/codex-exec-adapter.ts');
 const finalMessagePath = path.join(dir, 'parser-final-message.txt');
 fs.writeFileSync(finalMessagePath, 'CODEX_PARSER_OK\n');
 const successThenHarmless = createCodexExecJsonlParser(finalMessagePath);
 assert.equal(successThenHarmless.parseLine(JSON.stringify({ type: 'turn.completed' })).phase, 'completed');
 assert.equal(successThenHarmless.parseLine(JSON.stringify({ type: 'usage', total_tokens: 12 })).phase, 'completed', 'Trailing harmless usage still succeeds.');
 assert.deepEqual(successThenHarmless.finish(), { state: 'completed', output: 'CODEX_PARSER_OK' });
 const successThenError = createCodexExecJsonlParser(finalMessagePath);
 assert.equal(successThenError.parseLine(JSON.stringify({ type: 'turn.completed' })).phase, 'completed');
 assert.equal(successThenError.parseLine(JSON.stringify({ type: 'error', message: 'late boom' })).phase, 'failed', 'Trailing error after success must fail.');
 assert.match(successThenError.finish()?.error ?? '', /late boom/);

 const requestedModel = 'gpt-6.1-sol-exact-passthrough';
 const launch = resolveCodexExecLaunch({ adapter: 'codex-exec', command: 'codex', asyncDir: dir, stepIndex: 0, model: requestedModel });
 assert.equal(launch.args[launch.args.indexOf('-m') + 1], requestedModel);
 assert.equal(launch.args.filter((arg) => arg === requestedModel).length, 1, 'Adapter argv must carry the exact requested model and no other model literal.');
 const generic = resolveExternalCliRunnerStatus({ adapter: 'codex-exec', command: 'codex' });
 assert.equal(generic.capabilities.supervisor, 'unsupported');
 const metadata = { channelDir: path.join(dir, 'channel'), runId: 'run-owned', agent: 'codex-exec', childIndex: 0, orchestratorSessionId: 'root-owned', model: requestedModel };
 assert.throws(() => bindNativeCliSupervisor('codex-exec', launch, { ...metadata, orchestratorSessionId: '' }, dir));
 const filesBeforeDenial = fs.readdirSync(dir).sort();
 assert.throws(() => bindNativeCliSupervisor('codex-exec', launch, metadata, dir, { supervisor: false }), /explicitly disabled/);
 assert.deepEqual(fs.readdirSync(dir).sort(), filesBeforeDenial, 'Explicit narrowing must reject before owner metadata or pane allocation.');
 const bound = bindNativeCliSupervisor('codex-exec', launch, metadata, dir);
 assert.ok(!launch.args.includes('--model'), 'Binding must not mutate the generic adapter.');
 assert.ok(!bound.args.includes('--model'), 'The adapter owns model injection; binding adds supervisor config only.');
 assert.equal(bound.args.filter((arg) => arg === requestedModel).length, 1, 'Exactly one exact-model flag in bound argv.');
 assert.ok(bound.args.includes('mcp_servers.pi_supervisor.required=true'), 'Missing MCP server must fail CLI startup, not silently remove supervisor.');
 assert.equal(fs.statSync(bound.ownerPath).mode & 0o777, 0o600);
 const { model: _model, ...ownerMetadata } = metadata;
 assert.deepEqual(JSON.parse(fs.readFileSync(bound.ownerPath, 'utf8')), ownerMetadata);
 const status = describeNativeCliSupervisor({ ...generic, args: bound.args }, bound.supervisorBinding);
 assert.equal(status.capabilities.supervisor, 'native-mcp');
 assert.equal(status.capabilities.resume, false); assert.equal(status.capabilities.extensionBindings, false); assert.equal(status.capabilities.steer, false);
 assert.deepEqual(normalizeExternalCliRunnerStatus(status).supervisorBinding, bound.supervisorBinding);
 assert.equal(externalCliReceiptMetadata({ runner: status }).supervisor.mode, 'native-mcp');
 assert.equal(normalizeExternalCliRunnerStatus({ ...status, adapter: { ...status.adapter, id: 'claude-code' } }).capabilities.supervisor, 'unsupported');
 assert.equal(normalizeExternalCliRunnerStatus({ ...status, supervisorBinding: { ...bound.supervisorBinding, runId: '' } }).capabilities.supervisor, 'unsupported');
 assert.throws(() => describeNativeCliSupervisor({ ...generic, machine: {} }, bound.supervisorBinding));
 const claudeGeneric = resolveExternalCliRunnerStatus({ adapter: 'claude-code', command: 'claude' });
 const claudeDescribed = describeNativeCliSupervisor(claudeGeneric, bound.supervisorBinding);
 assert.equal(claudeDescribed.capabilities.supervisor, 'unsupported', 'Claude native panes bind owner metadata but do not claim MCP supervisor');
 assert.deepEqual(claudeDescribed.supervisorBinding, bound.supervisorBinding);
 const claudeBound = bindNativeCliSupervisor('claude-code', { command: 'claude', args: ['-p', '--model', 'claude-opus-5-5'] }, metadata, dir);
 assert.deepEqual(claudeBound.args, ['-p', '--model', 'claude-opus-5-5'], 'Claude binding must not mutate argv or inject MCP');
 assert.equal(claudeBound.supervisorBinding, undefined, 'Direct Claude without supervisor bit must not return a binding');
 assert.equal(fs.statSync(claudeBound.ownerPath).mode & 0o777, 0o600);

 {
  const { resolveClaudeCodeLaunch, CLAUDE_SUPERVISOR_ALLOWED_TOOL, CLAUDE_EMPTY_MCP_CONFIG } = await import('../src/runs/shared/claude-code-adapter.ts');
  const { claudeSupervisorArgsValid } = await import('../src/runs/shared/external-cli-contract.ts');
  const { buildWorkflowReceipt, writeWorkflowReceipt, readWorkflowReceipt } = await import('../src/workflows/workflow-receipt.ts');
  const reviewerLaunch = resolveClaudeCodeLaunch({
   adapter: 'claude-code',
   command: 'claude',
   toolPlan: { tools: ['read', 'grep', 'find', 'ls', 'contact_supervisor'], requiredTools: ['read', 'grep', 'find', 'ls'] },
  });
  assert.equal(reviewerLaunch.supervisor, true);
  const reviewerBound = bindNativeCliSupervisor('claude-code', reviewerLaunch, { ...metadata, agent: 'claude-code', channelDir: path.join(dir, 'claude-channel') }, dir);
  assert.ok(reviewerBound.supervisorBinding);
  assert.equal(fs.statSync(reviewerBound.ownerPath).mode & 0o777, 0o600);
  const mcpPath = reviewerBound.args[reviewerBound.args.indexOf('--mcp-config') + 1];
  assert.ok(path.isAbsolute(mcpPath));
  assert.notEqual(mcpPath, CLAUDE_EMPTY_MCP_CONFIG);
  assert.equal(fs.statSync(mcpPath).mode & 0o777, 0o600);
  const mcpConfig = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
  assert.equal(mcpConfig.mcpServers.pi_supervisor.type, 'stdio');
  assert.equal(mcpConfig.mcpServers.pi_supervisor.timeout, 600000);
  assert.equal(mcpConfig.mcpServers.pi_supervisor.alwaysLoad, true);
  assert.ok(claudeSupervisorArgsValid(reviewerBound.args));
  assert.ok(reviewerBound.args[reviewerBound.args.indexOf('--allowedTools') + 1].split(',').includes(CLAUDE_SUPERVISOR_ALLOWED_TOOL));
  const reviewerStatus = describeNativeCliSupervisor(
   resolveExternalCliRunnerStatus({ adapter: 'claude-code', command: 'claude', args: reviewerBound.args }),
   reviewerBound.supervisorBinding,
  );
  assert.equal(reviewerStatus.capabilities.supervisor, 'native-mcp');
  assert.equal(reviewerStatus.safety.mcp, 'supervisor-strict');
  assert.equal(reviewerStatus.safety.permissionMode, 'dontAsk');
  const receipt = externalCliReceiptMetadata({ runner: reviewerStatus });
  assert.equal(receipt.supervisor.mode, 'native-mcp');
  const receiptRoot = fs.mkdtempSync(path.join(dir, 'receipt-'));
  const receiptDir = path.join(receiptRoot, 'wf-claude-native');
  fs.mkdirSync(receiptDir, { mode: 0o700 });
  const child = {
   key: 'reviewer',
   ok: true,
   output: 'ok',
   artifactPaths: [],
   runId: 'run-owned',
   resumability: { state: 'not-resumable', reason: 'external-cli' },
   externalAdapter: receipt,
  };
  writeWorkflowReceipt(receiptDir, buildWorkflowReceipt({ workflowRunId: 'wf-claude-native', state: 'complete', children: [child] }));
  const roundTrip = readWorkflowReceipt(receiptRoot, 'wf-claude-native');
  assert.equal(roundTrip.entries.reviewer.externalAdapter.supervisor.mode, 'native-mcp');
  const forgedDir = path.join(receiptRoot, 'wf-claude-forged');
  fs.mkdirSync(forgedDir, { mode: 0o700 });
  const forged = structuredClone(receipt);
  forged.supervisor = { mode: 'unsupported', reason: 'forged' };
  forged.capabilities = { ...forged.capabilities, supervisor: 'unsupported' };
  forged.safety = { ...forged.safety, mcp: 'supervisor-strict' };
  writeWorkflowReceipt(forgedDir, buildWorkflowReceipt({
   workflowRunId: 'wf-claude-forged',
   state: 'complete',
   children: [{ ...child, externalAdapter: forged }],
  }));
  assert.throws(() => readWorkflowReceipt(receiptRoot, 'wf-claude-forged'), /safety\.mcp does not match|supervisor mode/);

  const oracleLaunch = resolveClaudeCodeLaunch({
   adapter: 'claude-code-writer',
   command: 'claude',
   toolPlan: { tools: ['read', 'grep', 'find', 'ls', 'bash'], requiredTools: ['read', 'grep', 'find', 'ls', 'bash'] },
  });
  assert.equal(oracleLaunch.supervisor, undefined);
  const oracleBound = bindNativeCliSupervisor('claude-code-writer', oracleLaunch, { ...metadata, agent: 'claude-code-writer', channelDir: path.join(dir, 'oracle-channel'), childIndex: 1 }, dir);
  assert.equal(oracleBound.supervisorBinding, undefined);
  assert.equal(oracleBound.args[oracleBound.args.indexOf('--mcp-config') + 1], CLAUDE_EMPTY_MCP_CONFIG);
  assert.equal(oracleBound.args[oracleBound.args.indexOf('--allowedTools') + 1].includes(CLAUDE_SUPERVISOR_ALLOWED_TOOL), false);

  const preflightSource = fs.readFileSync(new URL('../src/runs/shared/external-cli-preflight.ts', import.meta.url), 'utf8');
  assert.match(preflightSource, /MAX_PROBE_TIMEOUT_MS = 15_000/, 'Local preflight ceiling must stay at the operator-approved 15 seconds');
  assert.match(preflightSource, /MAX_REMOTE_PROBE_TIMEOUT_MS = 15_000/);
 }

 // A declared codex profile carries no model. The zero-model suite must not launch the real CLI,
// so the pin is checked at the adapter and the runner wiring is pinned by a source assertion that
// fails if the default is removed.
const pinned = resolveCodexExecLaunch({ adapter: 'codex-exec', command: 'codex', asyncDir: dir, stepIndex: 9, model: CODEX_NATIVE_DEFAULT_MODEL });
assert.equal(pinned.args.filter((arg) => arg === 'gpt-6.1-sol').length, 1, 'The documented pin reaches the codex argv exactly once.');
const runnerSource = fs.readFileSync(new URL('../src/runs/background/subagent-runner.ts', import.meta.url), 'utf8');
assert.match(runnerSource, /modelPassthrough = CODEX_NATIVE_DEFAULT_MODEL/, 'The runner must apply the pin for a declared codex profile instead of letting the CLI choose.');
assert.match(runnerSource, /nativeResolvedModelId !== undefined/, 'Routed-but-empty must be distinguished from an undeclared profile.');
assert.match(runnerSource, /refusing to invent a substitute/, 'Routed empty model id must fail closed instead of applying the pin.');

 // N1: serialized preflight must not strip validate(); rebuilt local preflight refuses unsupported CLIs.
 {
  const { runExternalCli } = await import('../src/runs/shared/external-cli-runner.ts');
  const { clearExternalCliPreflightCacheForTests } = await import('../src/runs/shared/external-cli-preflight.ts');
  clearExternalCliPreflightCacheForTests();
  const unsupported = path.join(dir, 'fake-codex-unsupported');
  fs.writeFileSync(unsupported, `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1-}" == "--version" ]]; then echo "not-a-codex"; exit 0; fi
if [[ "\${1-}" == "exec" && "\${2-}" == "--help" ]]; then echo "no required flags"; exit 0; fi
echo "EXECUTED_UNSUPPORTED" >&2
exit 99
`, { mode: 0o700 });
  const supported = path.join(dir, 'fake-codex-supported');
  fs.writeFileSync(supported, `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1-}" == "--version" ]]; then echo "codex-cli 0.0.0-test"; exit 0; fi
if [[ "\${1-}" == "exec" && "\${2-}" == "--help" ]]; then
  cat <<'EOF'
Run Codex non-interactively
  --json
  --output-last-message
  --ephemeral
  --ignore-user-config
  --ignore-rules
  --skip-git-repo-check
  --sandbox
  read-only
  --config
EOF
  exit 0
fi
# Consume stdin prompt then emit a completed turn with final message artifact.
cat >/dev/null
final=""
prev=""
for arg in "$@"; do
  if [[ "$prev" == "--output-last-message" ]]; then final="$arg"; fi
  prev="$arg"
done
printf 'CODEX_FAKE_OK\\n' > "$final"
printf '%s\\n' '{"type":"turn.completed"}'
`, { mode: 0o700 });

  const cliRunnerSource = fs.readFileSync(new URL('../native-host/cli-runner.ts', import.meta.url), 'utf8');
  assert.equal(cliRunnerSource.includes('...(input.preflight ? { preflight: input.preflight }'), false, 'Descriptor must omit preflight entirely.');
  assert.match(cliRunnerSource, /preflight: launch\.preflight/, 'Child merge must keep the locally rebuilt preflight.');
  assert.match(cliRunnerSource, /runOwnedDirsSafeToDelete/, 'Cleanup must gate on termination proof.');
  assert.match(cliRunnerSource, /record\.state === "settled"/, 'Retained/uncertain branches must not delete run-owned dirs.');

  const badLaunch = resolveCodexExecLaunch({ adapter: 'codex-exec', command: unsupported, asyncDir: dir, stepIndex: 11 });
  // Simulate the child host: JSON round-trip drops functions; local rebuild restores validate().
  const serializedInput = JSON.parse(JSON.stringify({
    command: badLaunch.command,
    args: badLaunch.args,
    cwd: dir,
    prompt: 'probe',
    asyncDir: dir,
    stepIndex: 11,
    environment: badLaunch.environment,
  }));
  const rebuilt = resolveCodexExecLaunch({ adapter: 'codex-exec', command: unsupported, asyncDir: dir, stepIndex: 11 });
  const refused = await runExternalCli({ ...rebuilt, ...serializedInput, preflight: rebuilt.preflight, prompt: 'probe', cwd: dir });
  assert.equal(refused.exitCode, 1);
  assert.match(refused.error ?? '', /Unsupported Codex version/);
  assert.ok(!(refused.error ?? '').includes('EXECUTED_UNSUPPORTED'), 'Unsupported CLI must be refused before execution.');

  clearExternalCliPreflightCacheForTests();
  const goodLaunch = resolveCodexExecLaunch({ adapter: 'codex-exec', command: supported, asyncDir: dir, stepIndex: 12 });
  const goodSerialized = JSON.parse(JSON.stringify({
    command: goodLaunch.command,
    args: goodLaunch.args,
    cwd: dir,
    prompt: 'probe',
    asyncDir: dir,
    stepIndex: 12,
    environment: goodLaunch.environment,
  }));
  const goodRebuilt = resolveCodexExecLaunch({ adapter: 'codex-exec', command: supported, asyncDir: dir, stepIndex: 12 });
  const ok = await runExternalCli({ ...goodRebuilt, ...goodSerialized, preflight: goodRebuilt.preflight, prompt: 'probe', cwd: dir });
  assert.equal(ok.exitCode, 0, 'Supported fake CLI must still run after local preflight rebuild.');
  assert.match(ok.output ?? '', /CODEX_FAKE_OK/);
 }

console.log('PASS: exact native opt-in, private owner binding, pinned real-CLI model arguments, trailing-event fail-closed, declared codex keeps its pin, routed-empty fails, preflight validate survives serialization, retained cleanup gated, scoped supervisor receipts, unchanged generic/remote adapters and unsupported Pi capabilities. Zero model calls.');
} finally {
 if (saved.module === undefined) delete process.env.PI_SUBAGENT_LOCAL_BACKEND_MODULE; else process.env.PI_SUBAGENT_LOCAL_BACKEND_MODULE = saved.module;
 if (saved.registry === undefined) delete process.env.PI_NATIVE_WORKBENCH_DIR; else process.env.PI_NATIVE_WORKBENCH_DIR = saved.registry;
 fs.rmSync(dir, { recursive: true, force: true });
}
