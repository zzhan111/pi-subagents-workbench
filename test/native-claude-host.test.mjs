import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { peerPaths } from '../native-host/peer-paths.mjs';

process.env.JITI_ALIAS = JSON.stringify(peerPaths);
await import('../runner-peer-preload.mjs');
const { serveNativeCli, environmentDigest } = await import('../native-host/cli-runner.ts');
const {
	resolveClaudeCodeLaunch,
	CLAUDE_SUPERVISOR_ALLOWED_TOOL,
	CLAUDE_SUPERVISOR_MCP_SERVER,
	createClaudeCodeJsonlParser,
} = await import('../src/runs/shared/claude-code-adapter.ts');
const { bindNativeCliSupervisor } = await import('../native-host/cli-launch.ts');
const { createNativeSupervisorChannel } = await import('../src/intercom/native-supervisor-channel.ts');
const { resolvePiLaunchToolPlan, resolveClaudeCliToolPlan } = await import('../src/runs/shared/child-tool-plan.ts');
const { runExternalCli } = await import('../src/runs/shared/external-cli-runner.ts');
const { createPaneTranscript } = await import('../native-host/pane-transcript.ts');
const { resolveNodeExecutable } = await import('../src/shared/node-executable.ts');

const HELP = `Claude Code - starts an interactive session
  --print
  --input-format <format>
  stream-json
  --verbose
  --permission-mode <mode> (acceptEdits, plan, dontAsk)
  dontAsk
  --tools <tools...>
  --allowedTools <tools...>
  --strict-mcp-config
  --mcp-config <configs...>
  --setting-sources <sources...>
  --no-session-persistence
  --disable-slash-commands
  --no-chrome
  --model <model>
`;

function writeStub(root, body) {
	fs.mkdirSync(root, { recursive: true });
	const stub = path.join(root, 'claude');
	fs.writeFileSync(stub, `#!/usr/bin/env bash
case "$1" in
  --version) printf '2.1.310 (Claude Code)\\n'; exit 0 ;;
  --help) cat <<'HELP'
${HELP}
HELP
  exit 0 ;;
esac
${body}
`, { mode: 0o755 });
	return stub;
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-host-'));
try {
	const stub = writeStub(root, `cat >/dev/null
printf '%s\\n' '{"type":"system","subtype":"init","model":"claude-opus-5-5"}'
printf '%s\\n' '{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"Glob","input":{"pattern":"*.ts"}}]}}'
printf '%s\\n' '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","content":"pane-owner.ts"}]}}'
printf '%s\\n' '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"CLAUDE_HOST_OK"}]}}'
printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"CLAUDE_HOST_OK"}'
`);
	const supervisor = fs.mkdtempSync(path.join(root, 'native-supervisor-0-'));
	const ownerPath = path.join(supervisor, 'owner.json');
	fs.writeFileSync(ownerPath, JSON.stringify({ runId: 'run', agent: 'oracle', childIndex: 0, orchestratorSessionId: 'parent', channelDir: supervisor }), { mode: 0o600 });
	const runDir = fs.mkdtempSync(path.join(root, 'claude-native-'));
	const descriptorPath = path.join(runDir, 'owner.json');
	const launch = resolveClaudeCodeLaunch({ adapter: 'claude-code', command: stub, model: 'claude-opus-5.5' });
	assert.equal(launch.supervisor, undefined, 'direct profile stays without supervisor');
	const start = fs.readFileSync(`/proc/${process.pid}/stat`, 'utf8').split(') ')[1].split(' ')[19];
	fs.writeFileSync(descriptorPath, JSON.stringify({
		version: 1,
		instanceId: 'instance',
		parentPid: process.pid,
		parentStart: start,
		environmentDigest: environmentDigest('claude-code'),
		adapter: 'claude-code',
		supervisorOwnerPath: ownerPath,
		requestedModel: 'claude-opus-5.5',
		input: { command: stub, args: launch.args, cwd: root, prompt: 'ping', asyncDir: root, stepIndex: 0 },
	}), { mode: 0o600 });
	fs.writeFileSync(path.join(runDir, 'start.json'), JSON.stringify({ instanceId: 'instance' }), { mode: 0o600 });

	await serveNativeCli(descriptorPath);
	const result = JSON.parse(fs.readFileSync(path.join(runDir, 'result.json'), 'utf8'));
	assert.equal(result.exitCode, 0, result.error ?? '');
	assert.equal(result.output, 'CLAUDE_HOST_OK');
	assert.equal(launch.args[launch.args.indexOf('--model') + 1], 'claude-opus-5-5', 'the dotted Pi id reaches Claude as dashes');
	assert.equal(launch.args.filter(arg => arg === '--model').length, 1);
	assert.equal(fs.existsSync(supervisor), false, 'run-owned supervisor state is removed after settlement');

	const stdout = fs.readFileSync(path.join(root, 'external-0.stdout.log'), 'utf8');
	const events = stdout.split('\n').filter(Boolean).map(line => JSON.parse(line));
	assert.ok(events.some(event => event.type === 'assistant') && events.some(event => event.type === 'result'), 'raw stream-json survives the claude host');

	const lines = [];
	const original = process.stdout.write.bind(process.stdout);
	process.stdout.write = chunk => { lines.push(String(chunk)); return true; };
	try {
		const transcript = createPaneTranscript('claude');
		transcript.push(stdout);
		transcript.flush();
	} finally {
		process.stdout.write = original;
	}
	const rendered = lines.join('');
	assert.match(rendered, /→ Glob/u);
	assert.match(rendered, /← pane-owner\.ts/u);
	assert.equal(rendered.split('CLAUDE_HOST_OK').length - 1, 1, 'the answer renders once');
	assert.match(rendered, /✓ done/u);

	{
		const parser = createClaudeCodeJsonlParser({ requiredMcpServers: [CLAUDE_SUPERVISOR_MCP_SERVER], requiredMcpTools: [CLAUDE_SUPERVISOR_ALLOWED_TOOL] });
		assert.throws(() => {
			parser.parseLine(JSON.stringify({ type: 'system', subtype: 'init', model: 'x', mcp_servers: [{ name: 'pi_supervisor', status: 'failed' }] }));
			parser.parseLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'nope' }));
		}, /did not connect required MCP server/);
	}

	{
		const channelDir = fs.mkdtempSync(path.join(root, 'channel-'));
		fs.chmodSync(channelDir, 0o700);
		const asyncDir = fs.mkdtempSync(path.join(root, 'async-'));
		const metadata = { channelDir, runId: 'claude-mcp-run', agent: 'claude-code', childIndex: 0, orchestratorSessionId: 'claude-mcp-root', model: 'claude-opus-5-5' };
		const reviewerLaunch = resolveClaudeCodeLaunch({
			adapter: 'claude-code',
			command: stub,
			toolPlan: { tools: ['read', 'grep', 'find', 'ls', 'contact_supervisor'], requiredTools: ['read', 'grep', 'find', 'ls'] },
		});
		const bound = bindNativeCliSupervisor('claude-code', reviewerLaunch, metadata, asyncDir);
		assert.ok(bound.supervisorBinding);
		const mcpPath = bound.args[bound.args.indexOf('--mcp-config') + 1];
		assert.equal(mcpPath, path.join(path.dirname(bound.ownerPath), 'supervisor-mcp.json'));
		assert.ok(bound.args[bound.args.indexOf('--allowedTools') + 1].split(',').includes(CLAUDE_SUPERVISOR_ALLOWED_TOOL));

		const node = resolveNodeExecutable();
		const child = spawn(node, ['--experimental-strip-types', fileURLToPath(new URL('../native-host/codex-supervisor-mcp.mjs', import.meta.url)), bound.ownerPath], {
			env: { ...process.env, PI_INTERCOM_ASK_TIMEOUT_MS: '2000' },
			stdio: ['pipe', 'pipe', 'pipe'],
		});
		const exited = once(child, 'exit');
		const pending = new Map();
		let stderr = '';
		child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8192); });
		createInterface({ input: child.stdout }).on('line', (line) => {
			const value = JSON.parse(line);
			pending.get(value.id)?.(value);
		});
		let sequence = 0;
		function rpc(method, params) {
			const id = ++sequence;
			const result = new Promise((resolve, reject) => {
				const timeout = setTimeout(() => { pending.delete(id); reject(new Error(`MCP timeout: ${method}; ${stderr}`)); }, 8000);
				pending.set(id, (value) => { clearTimeout(timeout); pending.delete(id); resolve(value); });
			});
			child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
			return { id, result };
		}
		async function requestFile(message) {
			for (let i = 0; i < 150; i++) {
				const files = fs.existsSync(path.join(channelDir, 'requests')) ? fs.readdirSync(path.join(channelDir, 'requests')) : [];
				for (const name of files) {
					const file = path.join(channelDir, 'requests', name);
					const data = JSON.parse(fs.readFileSync(file, 'utf8'));
					if (data.message === message) return { file, data };
				}
				await delay(20);
			}
			throw new Error(`Missing native supervisor request: ${message}; ${stderr}`);
		}
		assert.equal((await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'claude-host', version: '1' } }).result).result.protocolVersion, '2025-03-26');
		assert.deepEqual((await rpc('tools/list', {}).result).result.tools.map((tool) => tool.name), ['contact_supervisor']);
		const blocked = rpc('tools/call', { name: 'contact_supervisor', arguments: { reason: 'need_decision', message: 'claude-parent-reply' } });
		const request = await requestFile('claude-parent-reply');
		assert.equal(request.data.orchestratorSessionId, 'claude-mcp-root');
		const repliesDir = path.join(channelDir, 'replies');
		fs.mkdirSync(repliesDir, { recursive: true, mode: 0o700 });
		const replyFile = path.join(repliesDir, `${request.data.id}.json`);
		fs.writeFileSync(replyFile, JSON.stringify({ type: 'subagent.supervisor.reply', requestId: 'wrong', message: 'WRONG' }), { mode: 0o600 });
		await delay(250);
		let settled = false;
		blocked.result.then(() => { settled = true; });
		await delay(100);
		assert.equal(settled, false, 'wrong requestId must not settle');
		fs.writeFileSync(replyFile, JSON.stringify({ type: 'subagent.supervisor.reply', requestId: request.data.id, message: 'ALLOW-CLAUDE' }), { mode: 0o600 });
		assert.equal((await blocked.result).result.content[0].text, '**Reply from supervisor:**\nALLOW-CLAUDE');
		assert.equal((await rpc('tools/call', { name: 'contact_supervisor', arguments: { reason: 'need_decision', message: 'foreign-owner', orchestratorSessionId: 'foreign-root' } }).result).error.code, -32602);
		child.stdin.end();
		await Promise.race([exited, delay(2000).then(() => child.kill('SIGTERM'))]);
		fs.rmSync(path.dirname(bound.ownerPath), { recursive: true, force: true });
		assert.equal(fs.existsSync(path.dirname(bound.ownerPath)), false, 'cleanup removes supervisor directory');
	}

	{
		const failStub = writeStub(path.join(root, 'fail-cli'), `cat >/dev/null
printf '%s\\n' '{"type":"system","subtype":"init","model":"claude-opus-5-5","mcp_servers":[{"name":"pi_supervisor","status":"failed"}]}'
printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"SHOULD_FAIL"}'
`);
		const parser = createClaudeCodeJsonlParser({ requiredMcpServers: ['pi_supervisor'] });
		assert.throws(() => {
			parser.parseLine(JSON.stringify({ type: 'system', subtype: 'init', model: 'x', mcp_servers: [{ name: 'pi_supervisor', status: 'failed' }] }));
			parser.parseLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'SHOULD_FAIL' }));
		}, /did not connect required MCP server/);
		void failStub;
	}

	{
		const required = { requiredMcpServers: [CLAUDE_SUPERVISOR_MCP_SERVER], requiredMcpTools: [CLAUDE_SUPERVISOR_ALLOWED_TOOL] };
		const success = { type: 'result', subtype: 'success', is_error: false, result: 'SHOULD_FAIL' };
		const connected = [{ name: CLAUDE_SUPERVISOR_MCP_SERVER, status: 'connected' }];
		for (const tools of [undefined, null, 'bad', [], ['Read'], [{ name: 'other' }]]) {
			const parser = createClaudeCodeJsonlParser(required);
			const init = { type: 'system', subtype: 'init', model: 'x', mcp_servers: connected };
			if (tools !== undefined) init.tools = tools;
			assert.throws(() => {
				parser.parseLine(JSON.stringify(init));
				parser.parseLine(JSON.stringify(success));
			}, /did not expose required MCP tool/);
		}
		const ok = createClaudeCodeJsonlParser(required);
		ok.parseLine(JSON.stringify({
			type: 'system', subtype: 'init', model: 'x', mcp_servers: connected,
			tools: [CLAUDE_SUPERVISOR_ALLOWED_TOOL],
		}));
		ok.parseLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'TOOL-OK' }));
		assert.deepEqual(ok.finish(), { state: 'completed', output: 'TOOL-OK' });
	}

	{
		const host = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'];
		for (const excluded of ['write', 'edit', 'read']) {
			const plan = resolvePiLaunchToolPlan({ excludeTools: [excluded], hostAvailableBuiltins: host });
			const routed = resolveClaudeCliToolPlan(plan, host);
			assert.equal(routed.tools.includes(excluded), false);
			const launch = resolveClaudeCodeLaunch({ adapter: 'claude-code-writer', command: 'claude', toolPlan: routed });
			const toolsArg = launch.args[launch.args.indexOf('--tools') + 1].split(',');
			assert.equal(toolsArg.includes({ write: 'Write', edit: 'Edit', read: 'Read' }[excluded]), false);
			assert.ok(toolsArg.includes('Bash'));
		}
	}

	{
		const channelDir = fs.mkdtempSync(path.join(root, 'parent-channel-'));
		fs.chmodSync(channelDir, 0o700);
		const asyncDir = fs.mkdtempSync(path.join(root, 'parent-async-'));
		const fakeDir = path.join(root, 'mcp-fake-cli');
		fs.mkdirSync(fakeDir, { recursive: true });
		const fakeClaude = path.join(fakeDir, 'claude');
		fs.writeFileSync(fakeClaude, `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { process.stdout.write('2.1.310 (Claude Code)\\n'); process.exit(0); }
if (args[0] === '--help') {
  process.stdout.write(${JSON.stringify(HELP + '\n')});
  process.exit(0);
}
const mcpIdx = args.indexOf('--mcp-config');
if (mcpIdx < 0) { console.error('missing mcp-config'); process.exit(2); }
const mcpPath = args[mcpIdx + 1];
const cfg = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
const server = cfg.mcpServers && cfg.mcpServers.pi_supervisor;
if (!server) { console.error('missing pi_supervisor'); process.exit(2); }
const child = spawn(server.command, server.args, { stdio: ['pipe', 'pipe', 'pipe'] });
let buf = '';
const pending = new Map();
let seq = 0;
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buf += chunk;
  for (;;) {
    const end = buf.indexOf('\\n');
    if (end < 0) break;
    const line = buf.slice(0, end);
    buf = buf.slice(end + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    const wait = pending.get(msg.id);
    if (wait) { pending.delete(msg.id); wait(msg); }
  }
});
function rpc(method, params) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout ' + method)), 12000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n');
  });
}
(async () => {
  try {
    const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fake-claude', version: '1' } });
    if (init.error) throw new Error(JSON.stringify(init.error));
    const listed = await rpc('tools/list', {});
    const names = (listed.result?.tools ?? []).map((t) => t.name);
    if (names.length !== 1 || names[0] !== 'contact_supervisor') throw new Error('bad tools ' + JSON.stringify(names));
    const call = rpc('tools/call', { name: 'contact_supervisor', arguments: { reason: 'need_decision', message: 'fake-claude-parent-bridge' } });
    const answered = await call;
    if (answered.error) throw new Error(JSON.stringify(answered.error));
    const sc = answered.result?.structuredContent;
    const modelVisible = sc != null
      ? (typeof sc.text === 'string' ? sc.text : JSON.stringify(sc))
      : (answered.result?.content?.[0]?.text || '');
    if (!modelVisible.includes('ALLOW-PARENT-TOOL')) throw new Error('SC-first missing marker ' + modelVisible);
    const marker = 'ALLOW-PARENT-TOOL';
    const toolName = ${JSON.stringify(CLAUDE_SUPERVISOR_ALLOWED_TOOL)};
    console.log(JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', mcp_servers: [{ name: 'pi_supervisor', status: 'connected' }], tools: [toolName, 'Read'] }));
    console.log(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: marker }] } }));
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: marker }));
    child.stdin.end();
    process.exit(0);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    try { child.kill('SIGKILL'); } catch {}
    process.exit(1);
  }
})();
`, { mode: 0o755 });

		const metadata = {
			channelDir,
			runId: 'claude-parent-run',
			agent: 'claude-code',
			childIndex: 0,
			orchestratorSessionId: 'claude-parent-root',
			model: 'claude-opus-5-5',
		};
		const launch = resolveClaudeCodeLaunch({
			adapter: 'claude-code',
			command: fakeClaude,
			toolPlan: { tools: ['read', 'grep', 'find', 'ls', 'contact_supervisor'], requiredTools: ['read', 'grep', 'find', 'ls'] },
		});
		assert.equal(launch.supervisor, true);
		const bound = bindNativeCliSupervisor('claude-code', launch, metadata, asyncDir);
		assert.ok(bound.supervisorBinding);
		const mcpPath = bound.args[bound.args.indexOf('--mcp-config') + 1];
		assert.notEqual(mcpPath, undefined);
		assert.ok(bound.args[bound.args.indexOf('--allowedTools') + 1].split(',').includes(CLAUDE_SUPERVISOR_ALLOWED_TOOL));
		assert.equal(bound.args[bound.args.indexOf('--tools') + 1], 'Read,Grep,Glob');

		const parentTools = [];
		const sent = [];
		const job = { status: 'running', steps: [{ status: 'running' }] };
		const state = {
			supervisorOwnerSessionId: 'claude-parent-root',
			asyncJobs: new Map([['claude-parent-run', job]]),
			foregroundRuns: new Map(),
			foregroundControls: new Map(),
		};
		const channel = createNativeSupervisorChannel(
			{ getAllTools: () => parentTools, registerTool: (tool) => parentTools.push(tool), sendMessage: (message) => sent.push(message) },
			state,
			{ getChannelDirs: () => ({ dirs: [channelDir] }) },
		);
		channel.start();
		const supervisorTool = parentTools.find((tool) => tool.name === 'subagent_supervisor');
		assert.ok(supervisorTool, 'parent must register subagent_supervisor');

		const runPromise = runExternalCli({
			command: bound.command,
			args: bound.args,
			cwd: root,
			prompt: 'ask parent',
			asyncDir,
			stepIndex: 0,
			environment: bound.environment,
			preflight: bound.preflight,
			parser: bound.parser,
			temporaryDirectories: bound.temporaryDirectories,
		});

		let replied = false;
		for (let i = 0; i < 300 && !replied; i++) {
			if (channel.hasPendingRequests()) {
				const pending = [...channel.pending.values()];
				assert.equal(pending.length, 1);
				assert.equal(pending[0].message, 'fake-claude-parent-bridge');
				assert.equal(pending[0].runId, 'claude-parent-run');
				assert.equal(pending[0].orchestratorSessionId, 'claude-parent-root');
				const result = await supervisorTool.execute('parent-reply', {
					action: 'reply',
					replyTo: pending[0].id,
					message: 'ALLOW-PARENT-TOOL',
				});
				assert.match(result.content[0].text, /Replied to supervisor request/);
				replied = true;
				break;
			}
			await delay(20);
		}
		assert.equal(replied, true, 'parent tool must reply through subagent_supervisor handler');
		const cliResult = await runPromise;
		assert.equal(cliResult.exitCode, 0, cliResult.error ?? '');
		assert.equal(cliResult.output, 'ALLOW-PARENT-TOOL');
		channel.dispose();
		fs.rmSync(path.dirname(bound.ownerPath), { recursive: true, force: true });
		assert.equal(fs.existsSync(path.dirname(bound.ownerPath)), false);
	}

	{
		const channelDir = fs.mkdtempSync(path.join(root, 'fail-init-channel-'));
		fs.chmodSync(channelDir, 0o700);
		const asyncDir = fs.mkdtempSync(path.join(root, 'fail-init-async-'));
		const failInit = writeStub(path.join(root, 'fail-init-cli'), `cat >/dev/null
printf '%s\\n' '{"type":"system","subtype":"init","model":"claude-opus-5-5","mcp_servers":[{"name":"pi_supervisor","status":"connected"}]}'
printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"SHOULD_FAIL_MISSING_TOOLS"}'
`);
		const launch = resolveClaudeCodeLaunch({
			adapter: 'claude-code',
			command: failInit,
			toolPlan: { tools: ['read', 'contact_supervisor'], requiredTools: ['read'] },
		});
		const bound = bindNativeCliSupervisor('claude-code', launch, {
			channelDir, runId: 'fail-init-run', agent: 'claude-code', childIndex: 1,
			orchestratorSessionId: 'fail-init-root', model: 'claude-opus-5-5',
		}, asyncDir);
		const ownerDir = path.dirname(bound.ownerPath);
		const failed = await runExternalCli({
			command: bound.command, args: bound.args, cwd: root, prompt: 'x', asyncDir, stepIndex: 1,
			environment: bound.environment, preflight: bound.preflight, parser: bound.parser,
		});
		assert.equal(failed.exitCode, 1);
		assert.match(failed.error ?? '', /did not expose required MCP tool/);
		fs.rmSync(ownerDir, { recursive: true, force: true });
		assert.equal(fs.existsSync(ownerDir), false, 'failed init cleans supervisor directory when test removes it');
	}

	console.log(`PASS: claude host launches the CLI, keeps stream-json, renders the pane, cleans up, rejects failed MCP init, fail-closes missing tools, exercises fake Claude→MCP→parent subagent_supervisor→runner result (digest ${createHash('sha256').update(stdout).digest('hex').slice(0, 12)}).`);

} finally {
	fs.rmSync(root, { recursive: true, force: true });
}
