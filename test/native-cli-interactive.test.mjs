import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { peerPaths } from '../native-host/peer-paths.mjs';

process.env.JITI_ALIAS = JSON.stringify(peerPaths);
await import('../runner-peer-preload.mjs');
const { claudeInteractiveArgs, codexInteractiveArgs, InteractiveUnavailable } = await import('../native-host/cli-interactive.ts');
const { environmentDigest } = await import('../native-host/cli-runner.ts');
const { resolveClaudeCodeLaunch } = await import('../src/runs/shared/claude-code-adapter.ts');
const { resolveCodexExecLaunch } = await import('../src/runs/shared/codex-exec-adapter.ts');

const { externalCliReceiptMetadata, resolveExternalCliRunnerStatus } = await import('../src/runs/shared/external-cli-contract.ts');
const { buildWorkflowReceipt, readWorkflowReceipt, writeWorkflowReceipt } = await import('../src/workflows/workflow-receipt.ts');

const harness = fileURLToPath(new URL('./support/interactive-cli-harness.mjs', import.meta.url));
const hostEntry = fileURLToPath(new URL('../native-host/cli-runner-entry.mjs', import.meta.url));
const hookScript = fileURLToPath(new URL('../native-host/cli-event-hook.mjs', import.meta.url));
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'interactive-cli-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const noTerminal = process.platform !== 'linux' || spawnSync('script', ['--version']).status !== 0;
const pty = { skip: noTerminal ? 'needs Linux and util-linux script' : false };

// Both stand-ins act out one scenario from $HOME/scenario.json through the real signals of the program.
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs'), { spawnSync, spawn } = require('node:child_process');
const args = process.argv.slice(2), flag = (name) => args[args.indexOf(name) + 1];
const scenario = JSON.parse(fs.readFileSync(process.env.HOME + '/scenario.json', 'utf8'));
fs.writeFileSync(process.env.HOME + '/seen.json', JSON.stringify({ args, tty: Boolean(process.stdin.isTTY && process.stdout.isTTY), env: { skip: process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY, secret: process.env.NOT_FOR_CHILD ?? null }, system: args.includes('--append-system-prompt-file') ? fs.readFileSync(flag('--append-system-prompt-file'), 'utf8') : null }));
if (args.includes('-p')) {
	process.stdin.resume(); process.stdin.on('end', () => {
		console.log(JSON.stringify({ type: 'system', subtype: 'init', model: 'm' }));
		console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'FROM-TRANSCRIPT' }));
	});
} else {
	const hooks = JSON.parse(fs.readFileSync(flag('--settings'), 'utf8')).hooks;
	const fire = (name, extra = {}) => spawnSync('sh', ['-c', hooks[name][0].hooks[0].command], { input: JSON.stringify({ hook_event_name: name, session_id: flag('--session-id'), permission_mode: 'dontAsk', ...extra }), encoding: 'utf8' }).stdout;
	process.on('SIGTERM', () => process.exit(143));
	setInterval(() => {}, 1000);
	console.log('FULL CLAUDE INTERFACE');
	(async () => { for (const step of scenario.steps) {
		if (step.exit !== undefined) process.exit(step.exit);
		else if (step.wait) await new Promise((r) => setTimeout(r, step.wait));
		else if (step.ready) fs.writeFileSync(step.ready, '{}');
		else if (step.orphan) { const child = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' }); child.unref(); fs.writeFileSync(process.env.HOME + '/orphan', String(child.pid)); }
		else fire(step.name, step.data);
	} })();
}
`;
const FAKE_CODEX = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2), home = process.env.HOME;
const scenario = JSON.parse(fs.readFileSync(home + '/scenario.json', 'utf8'));
fs.writeFileSync(home + '/seen.json', JSON.stringify({ args, codexHome: process.env.CODEX_HOME, config: fs.readFileSync(process.env.CODEX_HOME + '/config.toml', 'utf8'), login: fs.readFileSync(process.env.CODEX_HOME + '/auth.json', 'utf8') }));
fs.writeFileSync(process.env.CODEX_HOME + '/auth.json', 'REFRESHED');
const dir = process.env.CODEX_HOME + '/sessions/2026/01/01'; fs.mkdirSync(dir, { recursive: true });
const put = (file, type, payload) => fs.appendFileSync(dir + '/' + file, JSON.stringify({ type, payload }) + '\\n');
const main = 'rollout-2026-01-01T00-00-00-a.jsonl';
put(main, 'session_meta', { id: 'root-thread' });
console.log('FULL CODEX INTERFACE');
setInterval(() => {}, 1000);
(async () => { for (const step of scenario.steps) {
	if (step.wait) await new Promise((r) => setTimeout(r, step.wait));
	else put(step.child ? 'rollout-2026-01-01T00-00-01-b.jsonl' : main, 'event_msg', step.event);
} })();
`;

function scene(name, family, steps, { trust = true } = {}) {
	const dir = path.join(root, name);
	const at = (...parts) => path.join(dir, ...parts);
	for (const part of ['home/.codex', 'project', 'run', 'private', 'bin']) fs.mkdirSync(at(part), { recursive: true, mode: 0o700 });
	fs.writeFileSync(at('bin', family), family === 'claude' ? FAKE_CLAUDE : FAKE_CODEX, { mode: 0o755 });
	fs.writeFileSync(at('home/scenario.json'), JSON.stringify({ steps }));
	fs.writeFileSync(at('home/.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, projects: { [at('project')]: { hasTrustDialogAccepted: trust } } }));
	fs.writeFileSync(at('home/.codex/auth.json'), 'LOGIN');
	return { dir, at, seen: () => JSON.parse(fs.readFileSync(at('home/seen.json'), 'utf8')) };
}
function launchFor(family, s) {
	return family === 'claude'
		? resolveClaudeCodeLaunch({ adapter: 'claude-code-writer', command: s.at('bin/claude'), model: 'claude-sonnet-5.5', toolPlan: { tools: ['read', 'bash'], requiredTools: ['read'] } })
		: resolveCodexExecLaunch({ adapter: 'codex-exec', command: s.at('bin/codex'), asyncDir: s.at('run'), stepIndex: 0, model: 'gpt-6.1-sol' });
}
async function onTerminal(s, command, { type, env = {} } = {}) {
	const child = spawn('script', ['-qec', command, '/dev/null'], { cwd: s.at('project'), env: { PATH: process.env.PATH, TERM: 'xterm-256color', HOME: s.at('home'), ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
	let screen = '';
	child.stdout.on('data', (chunk) => { screen += chunk; });
	if (type) setTimeout(() => child.stdin.write(type), 1500);
	await new Promise((resolve) => child.once('close', resolve));
	return screen;
}
async function run(name, family, steps, extra = {}) {
	const s = scene(name, family, steps, extra);
	extra.arrange?.(s);
	const launch = launchFor(family, s);
	const config = {
		input: { command: launch.command, args: launch.args, environment: launch.environment, finalOutputPath: launch.finalOutputPath, cwd: s.at('project'), prompt: 'unused', asyncDir: s.at('run'), stepIndex: 0 },
		options: { family, prompt: { system: 'Be exact.', task: extra.task ?? 'Check the tide model' }, privateDir: s.at('private'), timings: { startMs: 3000, settleMs: 400, interruptedMs: 500, promptMs: 500, termMs: 1000, ...extra.timings }, ...(extra.supervisor ? { supervisorReadyPath: s.at('private/ready.json') } : {}) },
		request: extra.request, resultFile: s.at('result.json'), processFile: s.at('process.json'),
	};
	fs.writeFileSync(s.at('config.json'), JSON.stringify(config));
	s.screen = await onTerminal(s, [process.execPath, '--experimental-strip-types', harness, s.at('config.json')].map(quote).join(' '), extra);
	s.result = JSON.parse(fs.readFileSync(s.at('result.json'), 'utf8'));
	return s;
}
const gone = (pid) => { try { process.kill(pid, 0); return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').includes(') Z '); } catch { return true; } };
const start = { name: 'UserPromptSubmit' };
const stopWith = (message, extra = {}) => ({ name: 'Stop', data: { last_assistant_message: message, background_tasks: [], session_crons: [], ...extra } });

test('every limit of the print launch carries over and an unknown option is refused', () => {
	const claude = resolveClaudeCodeLaunch({ adapter: 'claude-code', command: 'claude', model: 'claude-opus-5.5', overrideArgs: ['--effort', 'high'], toolPlan: { tools: ['read', 'grep'], requiredTools: [] } });
	assert.deepEqual(claudeInteractiveArgs(claude.args), ['--permission-mode', 'dontAsk', '--tools', 'Read,Grep', '--allowedTools', 'Read,Grep', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--setting-sources', 'user', '--disable-slash-commands', '--no-chrome', '--model', 'claude-opus-5-5', '--effort', 'high']);
	assert.throws(() => claudeInteractiveArgs([...claude.args, '--max-turns', '3']), InteractiveUnavailable);
	assert.throws(() => claudeInteractiveArgs(claude.args.filter((arg) => arg !== '--strict-mcp-config')), InteractiveUnavailable);
	for (const [adapter, sandbox] of [['codex-exec', 'read-only'], ['codex-exec-writer', 'workspace-write']]) {
		const codex = resolveCodexExecLaunch({ adapter, command: 'codex', asyncDir: root, stepIndex: 0, model: 'gpt-6.1-sol' });
		codex.args.splice(1, 0, '-c', 'mcp_servers.pi_supervisor.required=true');
		assert.deepEqual(codexInteractiveArgs(codex.args), { sandbox, args: ['-s', sandbox, '-a', 'never', '-c', 'mcp_servers.pi_supervisor.required=true', '-m', 'gpt-6.1-sol'] });
		assert.throws(() => codexInteractiveArgs([...codex.args.slice(0, -1), '--output-schema', 'x', '-']), InteractiveUnavailable);
		assert.throws(() => codexInteractiveArgs(codex.args.filter((arg) => arg !== '--ignore-user-config')), InteractiveUnavailable);
	}
});

test('a receipt says which interface ran, and an unknown value is rejected', () => {
	const metadata = externalCliReceiptMetadata({ runner: resolveExternalCliRunnerStatus({ adapter: 'codex-exec', command: 'codex' }), externalProcess: { startedAt: 1, stdoutPath: '/tmp/out', stderrPath: '/tmp/err', paneInterface: 'full' } });
	const save = (name, externalAdapter) => {
		fs.mkdirSync(path.join(root, 'receipts', name), { recursive: true });
		writeWorkflowReceipt(path.join(root, 'receipts', name), buildWorkflowReceipt({ workflowRunId: name, state: 'complete', children: [{ key: 'codex', ok: true, output: 'done', resumability: { state: 'not-resumable', reason: externalAdapter.nonResumableReason }, continuation: { runIds: [] }, externalAdapter, results: [], artifactPaths: [] }] }));
		return readWorkflowReceipt(path.join(root, 'receipts'), name).entries.codex.externalAdapter;
	};
	assert.equal(save('full', metadata).paneInterface, 'full');
	assert.throws(() => save('other', { ...metadata, paneInterface: 'half' }), /paneInterface is invalid/);
});

test('the event hook refuses a permission prompt and keeps tool input out of the event file', () => {
	const file = path.join(root, 'hook.jsonl');
	const ran = spawnSync(process.execPath, [hookScript, file], { input: JSON.stringify({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'npm publish', extra: { deep: true } } }), encoding: 'utf8' });
	assert.equal(JSON.parse(ran.stdout).hookSpecificOutput.decision.behavior, 'deny');
	const event = JSON.parse(fs.readFileSync(file, 'utf8'));
	assert.equal(event.tool_input, undefined);
	assert.equal(event.tool_summary, 'npm publish');
	assert.equal(spawnSync(process.execPath, [hookScript, file], { input: JSON.stringify({ hook_event_name: 'Stop' }), encoding: 'utf8' }).stdout, '');
});

test('Claude Code draws on the pane terminal and its answer settles the run', pty, async () => {
	const s = await run('claude-ok', 'claude', [start, { name: 'PreToolUse', data: { tool_name: 'Read', tool_input: { file_path: 'src/tide.js' } } }, { ready: path.join(root, 'claude-ok/private/ready.json') }, stopWith('MODEL OK')], { supervisor: true, env: { NOT_FOR_CHILD: 'x' } });
	assert.equal(s.result.exitCode, 0, s.result.error);
	assert.equal(s.result.output, 'MODEL OK');
	assert.equal(s.result.externalProcess.paneInterface, 'full');
	assert.match(s.screen, /FULL CLAUDE INTERFACE/);
	const seen = s.seen();
	assert.equal(seen.tty, true);
	assert.equal(seen.args.includes('-p'), false);
	assert.deepEqual(seen.args.slice(-2), ['--', 'Check the tide model']);
	assert.equal(seen.system, 'Be exact.');
	assert.deepEqual(seen.env, { skip: '1', secret: null });
	assert.match(fs.readFileSync(s.at('run/external-0.stdout.log'), 'utf8'), /Read src\/tide\.js\nMODEL OK/);
	assert.ok(gone(s.result.externalProcess.pid));
});

test('a run whose supervisor never connected is not reported as done', pty, async () => {
	const s = await run('claude-no-supervisor', 'claude', [start, stopWith('LOOKS FINE')], { supervisor: true });
	assert.equal(s.result.exitCode, 1);
	assert.match(s.result.error, /did not connect the required supervisor server/);
});

test('an API failure, an unanswered prompt, an interrupt and an early close all fail the run', pty, async () => {
	const failed = await run('claude-failed', 'claude', [start, { name: 'StopFailure', data: { error: 'rate_limit', last_assistant_message: 'API Error: Rate limit reached' } }]);
	assert.equal(failed.result.error, 'API Error: Rate limit reached');
	const asked = await run('claude-asked', 'claude', [start, { name: 'Notification', data: { notification_type: 'permission_prompt', message: 'Allow network access?' } }]);
	assert.match(asked.result.error, /only the person at its pane could answer: Allow network access\?/);
	const interrupted = await run('claude-interrupted', 'claude', [start, { name: 'Interrupt', data: { source: 'user' } }]);
	assert.match(interrupted.result.error, /interrupted in its pane/);
	const closed = await run('claude-closed', 'claude', [start, { wait: 300 }, { exit: 0 }]);
	assert.match(closed.result.error, /closed in its pane before it finished/);
	for (const s of [failed, asked, interrupted, closed]) assert.equal(s.result.exitCode, 1);
});

test('a message sent in the pane or a hook that continues the turn replaces the first answer', pty, async () => {
	const s = await run('claude-more', 'claude', [start, stopWith('FIRST'), start, { wait: 700 }, stopWith('SECOND'), { name: 'PreToolUse', data: { tool_name: 'Read' } }, { wait: 700 }, stopWith('THIRD')]);
	assert.equal(s.result.output, 'THIRD');
});

test('background commands are waited for, background agents only up to the cap', pty, async () => {
	const command = await run('claude-background', 'claude', [start, stopWith('WAITING', { background_tasks: [{ type: 'shell' }] }), { wait: 900 }, start, stopWith('DONE')]);
	assert.equal(command.result.output, 'DONE');
	const agent = await run('claude-background-cap', 'claude', [start, stopWith('PARTIAL', { background_tasks: [{ type: 'subagent' }] })], { timings: { backgroundMs: 500 } });
	assert.equal(agent.result.output, 'PARTIAL');
});

test('stop and timeout end the program and whatever it left behind', pty, async () => {
	for (const request of ['stop', 'timeout']) {
		const s = await run(`claude-${request}`, 'claude', [start, { orphan: true }], { request, timings: { startMs: 20_000 } });
		assert.equal(s.result.exitCode, 1);
		assert.equal(request === 'stop' ? s.result.stopped : s.result.timedOut, true);
		assert.ok(gone(s.result.externalProcess.pid));
		assert.ok(gone(Number(fs.readFileSync(s.at('home/orphan'), 'utf8'))), 'a detached descendant is ended too');
	}
});

test('nothing is started when the full interface would stop at a question of its own', pty, async () => {
	const cases = {
		'untrusted folder': [{ trust: false }, /trust this folder/],
		'first run': [{ arrange: (s) => fs.writeFileSync(s.at('home/.claude.json'), '{}') }, /first-run setup/],
		'unapproved key': [{ env: { ANTHROPIC_API_KEY: 'k'.repeat(40) } }, /ANTHROPIC_API_KEY/],
		'hooks off': [{ arrange: (s) => { fs.mkdirSync(s.at('home/.claude')); fs.writeFileSync(s.at('home/.claude/settings.json'), '{"disableAllHooks":true}'); } }, /hooks are turned off/],
		'stop hook': [{ arrange: (s) => { fs.mkdirSync(s.at('home/.claude')); fs.writeFileSync(s.at('home/.claude/settings.json'), '{"hooks":{"Stop":[{"hooks":[]}]}}'); } }, /Stop hook/],
		'long task': [{ task: 'x'.repeat(101 * 1024) }, /too long/],
	};
	for (const [name, [extra, message]] of Object.entries(cases)) {
		const s = await run(`claude-refused-${name.replaceAll(' ', '-')}`, 'claude', [start], extra);
		assert.equal(s.result.unavailable, true, name);
		assert.match(s.result.message, message);
		assert.equal(fs.existsSync(s.at('home/seen.json')), false, `${name}: the program was not started`);
	}
	const silent = await run('claude-silent', 'claude', [{ name: 'SessionStart' }], { timings: { startMs: 1200 } });
	assert.equal(silent.result.unavailable, true, 'no task was taken, so another route may run it');
	assert.ok(gone(JSON.parse(fs.readFileSync(silent.at('process.json'), 'utf8')).pid));
	const mute = await run('claude-mute', 'claude', [], { timings: { startMs: 700 } });
	assert.equal(mute.result.exitCode, 1, 'without any report the task may have begun, so it is not run twice');
	assert.match(mute.result.error, /did not report whether it took the task/);
	const quit = await run('claude-quit', 'claude', [{ exit: 3 }]);
	assert.equal(quit.result.unavailable, true);
});

test('a task that starts with a command character stays a message', pty, async () => {
	const s = await run('claude-slash', 'claude', [start, stopWith('OK')], { task: '/clear is broken' });
	assert.equal(s.seen().args.at(-1), 'Task:\n/clear is broken');
});

test('Codex runs from a private home, keeps the login and settles from its own session file', pty, async () => {
	const s = await run('codex-ok', 'codex', [
		{ event: { type: 'task_started' } },
		{ child: true, event: { type: 'task_complete', last_agent_message: 'A CHILD THREAD' } },
		{ event: { type: 'item_completed', item: { type: 'CommandExecution', command: ['cat', 'README.md'] } } }, { wait: 600 },
		{ event: { type: 'task_complete', last_agent_message: 'DOCS OK' } }, { event: { type: 'token_count' } },
	]);
	assert.equal(s.result.exitCode, 0, s.result.error);
	assert.equal(s.result.output, 'DOCS OK');
	assert.match(s.screen, /FULL CODEX INTERFACE/);
	const seen = s.seen();
	assert.ok(seen.codexHome.startsWith(s.at('home/.codex/tmp/pi-workbench-')), 'not in a directory the sandbox can write');
	assert.match(seen.config, /\[mcp_servers\.codex_tui\]\nurl = "http:\/\/127\.0\.0\.1:9\/mcp"\nenabled = false/, 'the interface adds no tools that exec lacks');
	assert.equal(seen.login, 'LOGIN');
	assert.equal(fs.readFileSync(s.at('home/.codex/auth.json'), 'utf8'), 'REFRESHED', 'a login refresh reaches the real file');
	assert.match(seen.config, /developer_instructions = "Be exact\."/);
	assert.match(seen.config, /approval_policy = "never"\nsandbox_mode = "read-only"/);
	assert.ok(seen.config.includes(`[projects.${JSON.stringify(s.at('project'))}]\ntrust_level = "trusted"`));
	assert.deepEqual(seen.args, ['--no-daemon', '-s', 'read-only', '-a', 'never', '-m', 'gpt-6.1-sol', '--', 'Check the tide model']);
	assert.equal(fs.readFileSync(s.at('process.json.thread'), 'utf8'), 'root-thread');
	assert.equal(fs.readFileSync(s.at('run/external-0.final-message.txt'), 'utf8'), 'DOCS OK');
	assert.deepEqual(fs.readdirSync(s.at('home/.codex')), ['auth.json', 'tmp']);
	assert.deepEqual(fs.readdirSync(s.at('home/.codex/tmp')), [], 'no session is left in the user home');
});

test('a failed Codex turn fails the run', pty, async () => {
	const s = await run('codex-failed', 'codex', [{ event: { type: 'task_started' } }, { event: { type: 'task_complete', last_agent_message: null, error: { message: 'usage limit reached' } } }]);
	assert.equal(s.result.error, 'usage limit reached');
	const empty = await run('codex-empty', 'codex', [{ event: { type: 'task_started' } }, { event: { type: 'task_complete', last_agent_message: null } }]);
	assert.match(empty.result.error, /without a final message/);
});

test('Codex is not opened where only exec keeps the same limits or login', pty, async () => {
	const cases = {
		project: [{ arrange: (s) => { fs.mkdirSync(s.at('project/.git')); fs.mkdirSync(s.at('project/.codex')); } }, /own \.codex settings/],
		key: [{ env: { CODEX_API_KEY: 'x' } }, /CODEX_API_KEY/],
		login: [{ arrange: (s) => fs.rmSync(s.at('home/.codex/auth.json')) }, /no file login/],
	};
	for (const [name, [extra, message]] of Object.entries(cases)) {
		const s = await run(`codex-refused-${name}`, 'codex', [], extra);
		assert.equal(s.result.unavailable, true, name);
		assert.match(s.result.message, message);
		assert.equal(fs.existsSync(s.at('home/seen.json')), false);
	}
});

/** The whole pane host: descriptor in, result.json out. */
async function host(name, options = {}) {
	const s = scene(name, 'claude', [start, stopWith('FROM-FULL')], options);
	fs.writeFileSync(s.at('bin/claude'), FAKE_CLAUDE.replace("const args = process.argv.slice(2)", `if (process.argv[2] === '--version') { console.log('2.1.358 (Claude Code)'); process.exit(0); }
if (process.argv[2] === '--help') { console.log('Claude Code - starts an interactive session --print --input-format stream-json --verbose --permission-mode acceptEdits, plan, dontAsk --tools --allowedTools --strict-mcp-config --mcp-config --setting-sources --no-session-persistence --disable-slash-commands --no-chrome --model'); process.exit(0); }
const args = process.argv.slice(2)`).replaceAll("process.env.HOME", JSON.stringify(s.at('home'))), { mode: 0o755 });
	const launch = resolveClaudeCodeLaunch({ adapter: 'claude-code', command: s.at('bin/claude') });
	const owner = s.at('private/owner.json');
	fs.writeFileSync(owner, JSON.stringify({ runId: 'run', orchestratorSessionId: 'parent' }), { mode: 0o600 });
	const previous = process.env.HOME;
	process.env.HOME = s.at('home');
	const digest = environmentDigest('claude-code');
	process.env.HOME = previous;
	fs.writeFileSync(s.at('run/owner.json'), JSON.stringify({ version: 1, instanceId: 'i', parentPid: process.pid, parentStart: fs.readFileSync(`/proc/${process.pid}/stat`, 'utf8').split(') ')[1].split(' ')[19], environmentDigest: digest, adapter: 'claude-code', supervisorOwnerPath: owner, requestedModel: 'm',
		...(options.transcript ? {} : { interactivePrompt: { system: 'Be exact.', task: 'ping' } }),
		input: { command: launch.command, args: launch.args, cwd: s.at('project'), prompt: 'ping', asyncDir: s.at('run'), stepIndex: 0 } }), { mode: 0o600 });
	fs.writeFileSync(s.at('run/start.json'), JSON.stringify({ instanceId: 'i' }), { mode: 0o600 });
	const env = Object.fromEntries(['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'USERPROFILE'].filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]));
	for (const key of Object.keys(process.env)) if (/^(?:ANTHROPIC_|CLAUDE_|AWS_|GOOGLE_|CLOUD_ML_|MCP_)/.test(key)) env[key] = process.env[key];
	s.screen = await onTerminal(s, [process.execPath, '--experimental-strip-types', hostEntry, s.at('run/owner.json')].map(quote).join(' '), { env });
	const error = s.at('run/error.json');
	assert.equal(fs.existsSync(error) ? fs.readFileSync(error, 'utf8') : '', '');
	s.result = JSON.parse(fs.readFileSync(s.at('run/result.json'), 'utf8'));
	assert.equal(fs.existsSync(s.at('private')), false, 'run-owned private files are removed');
	return s;
}
const cleanEnvironment = !process.env.ANTHROPIC_API_KEY && !process.env.CLAUDE_CONFIG_DIR;

test('the pane host shows the full interface, and says why when it falls back to the transcript', { skip: pty.skip || (cleanEnvironment ? false : 'needs an environment without its own Claude Code login') }, async () => {
	const full = await host('host-full');
	assert.equal(full.result.output, 'FROM-FULL');
	assert.match(full.screen, /FULL CLAUDE INTERFACE/);
	const untrusted = await host('host-untrusted', { trust: false });
	assert.equal(untrusted.result.output, 'FROM-TRANSCRIPT');
	assert.equal(untrusted.result.externalProcess.paneInterface, undefined);
	assert.match(untrusted.screen, /Transcript view: Claude Code has not been told to trust this folder/);
	const optedOut = await host('host-transcript', { transcript: true });
	assert.equal(optedOut.result.output, 'FROM-TRANSCRIPT');
	assert.doesNotMatch(optedOut.screen, /Transcript view/);
});
