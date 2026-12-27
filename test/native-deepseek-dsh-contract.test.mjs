import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { peerPaths } from '../native-host/peer-paths.mjs';

process.env.JITI_ALIAS = JSON.stringify(peerPaths);
await import('../runner-peer-preload.mjs');

const { resolveDeepSeekDshLaunch, createDeepSeekDshJsonlParser } = await import('../native-host/deepseek-dsh-adapter.ts');
const { environmentDigest } = await import('../native-host/cli-runner.ts');

const dir = fs.mkdtempSync(path.join(tmpdir(), 'pi-deepseek-dsh-contract-'));
const fakeKey = 'unit-test-deepseek-key-NOT-A-REAL-CREDENTIAL';
const saved = { models: process.env.PI_MODELS_JSON, dsh: process.env.PI_DSH_BIN, key: process.env.DEEPSEEK_API_KEY };

try {
	const fakeDsh = path.join(dir, 'fake-dsh');
	fs.writeFileSync(fakeDsh, `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1-}" == "--version" ]]; then echo "0.0.0-test"; exit 0; fi
if [[ "\${1-}" == "headless" && "\${2-}" == "--help" ]]; then
  cat <<'EOF'
Usage: dsh --profile headless [options] [task...]
  task               text; \`-\` reads stdin
  --json             write newline-delimited run events
  --session-id <id>  adopt a Session
EOF
  exit 0
fi
# Credentials must never enter captured test output.
printf 'key-len=%s\\n' "\${#DEEPSEEK_API_KEY}"
printf 'argv=%s\\n' "$*"
`, { mode: 0o700 });

	const modelsJson = path.join(dir, 'models.json');
	fs.writeFileSync(modelsJson, JSON.stringify({
		providers: {
			deepseek: {
				baseUrl: 'https://api.deepseek.com',
				api: 'openai-completions',
				apiKey: fakeKey,
				models: [{ id: 'deepseek-flash' }],
			},
		},
	}));

	const requestedModel = 'deepseek-flash-exact-passthrough';
	const launch = resolveDeepSeekDshLaunch({
		adapter: 'deepseek-dsh',
		command: fakeDsh,
		cwd: dir,
		asyncDir: dir,
		stepIndex: 0,
		model: requestedModel,
		readOnly: true,
	});

	assert.ok(launch.args.includes('--profile'));
	assert.equal(launch.args[launch.args.indexOf('--profile') + 1], 'headless');
	assert.ok(launch.args.includes('--patch'));
	assert.ok(launch.args.includes('--json'));
	assert.equal(launch.args.at(-1), '-');
	assert.equal(launch.args.indexOf('--json'), launch.args.length - 2);
	assert.ok(launch.parser && typeof launch.parser.parseLine === 'function');
	assert.deepEqual(
		launch.temporaryDirectories.map((entry) => path.basename(entry)).sort(),
		['external-0.dsh-home', 'external-0.dsh-patch'],
		'Launch must declare run-owned patch and home directories for settlement cleanup.',
	);
	assert.ok(fs.existsSync(path.join(dir, 'external-0.dsh-patch')));
	// Mirror native runNativeCli finally: remove declared temporaryDirectories after settlement.
	for (const directory of launch.temporaryDirectories) fs.rmSync(directory, { recursive: true, force: true });
	assert.ok(!fs.existsSync(path.join(dir, 'external-0.dsh-patch')));
	assert.ok(!fs.existsSync(path.join(dir, 'external-0.dsh-home')));
	const settledLaunch = resolveDeepSeekDshLaunch({
		adapter: 'deepseek-dsh',
		command: fakeDsh,
		cwd: dir,
		asyncDir: dir,
		stepIndex: 0,
		model: requestedModel,
		readOnly: true,
	});
	const patchPath = settledLaunch.args[settledLaunch.args.indexOf('--patch') + 1];
	assert.equal(patchPath, settledLaunch.patchPath);
	const { getAgentDir } = await import('../src/shared/utils.ts');
	assert.equal(
		settledLaunch.environment.values.PI_MODELS_JSON,
		path.join(getAgentDir(), 'models.json'),
		'Parent must pin PI_MODELS_JSON to the session agent dir, not leave the wrapper to fall back on ~/.pi/agent.',
	);

	const completed = createDeepSeekDshJsonlParser();
	assert.equal(completed.parseLine(JSON.stringify({ type: 'text', text: 'noise' })).phase, 'streaming');
	assert.equal(completed.parseLine(JSON.stringify({ type: 'final', text: '  DSH_JSON_PROBE_OK  ' })).phase, 'completed');
	assert.deepEqual(completed.finish(), { state: 'completed', output: 'DSH_JSON_PROBE_OK' });
	const trailing = completed.parseLine(JSON.stringify({ type: 'status', phase: 'turn_end', reason: { kind: 'completed' } }));
	assert.equal(trailing.phase, 'completed', 'Trailing harmless status after success still succeeds.');
	assert.deepEqual(completed.finish(), { state: 'completed', output: 'DSH_JSON_PROBE_OK' }, 'The terminal output survives trailing harmless events.');
	const trailingError = completed.parseLine(JSON.stringify({ type: 'error', message: 'late fail' }));
	assert.equal(trailingError.phase, 'failed', 'Trailing error after success must fail the run.');
	assert.match(completed.finish()?.error ?? '', /late fail/);

	const canceled = createDeepSeekDshJsonlParser();
	assert.equal(canceled.parseLine(JSON.stringify({ type: 'status', phase: 'turn_end', reason: { kind: 'canceled' } })).phase, 'failed');
	assert.match(canceled.finish()?.error ?? '', /canceled/);

	const errored = createDeepSeekDshJsonlParser();
	assert.equal(errored.parseLine(JSON.stringify({ type: 'error', message: 'hard fail' })).phase, 'failed');
	assert.match(errored.finish()?.error ?? '', /hard fail/);

	const patch = fs.readFileSync(patchPath, 'utf8');
	assert.match(patch, /model:\s*deepseek-flash-exact-passthrough/);
	assert.match(patch, /mode:\s*read-only/);
	assert.match(patch, /session-log-deepseek[\s\S]*disabled:\s*true/);
	assert.equal(fs.statSync(patchPath).mode & 0o777, 0o600);
	assert.ok(!patch.includes(fakeKey), 'Patch must never contain the API key.');
	assert.ok(!JSON.stringify(settledLaunch).includes(fakeKey), 'Launch descriptor must never contain the API key.');

	const writer = resolveDeepSeekDshLaunch({
		adapter: 'deepseek-dsh-writer',
		command: fakeDsh,
		cwd: dir,
		asyncDir: dir,
		stepIndex: 1,
		model: requestedModel,
	});
	const writerPatch = fs.readFileSync(writer.patchPath, 'utf8');
	assert.match(writerPatch, /mode:\s*workspace-write/);
	assert.notEqual(
		fs.readFileSync(patchPath, 'utf8').match(/mode:\s*(\S+)/)?.[1],
		writerPatch.match(/mode:\s*(\S+)/)?.[1],
		'read-only and workspace-write must produce different sandbox modes',
	);

	process.env.PI_MODELS_JSON = modelsJson;
	process.env.PI_DSH_BIN = fakeDsh;
	delete process.env.DEEPSEEK_API_KEY;
	const wrapper = fileURLToPath(new URL('../native-host/deepseek-launch.mjs', import.meta.url));
	const wrapped = spawnSync(process.execPath, [wrapper, '--version'], { encoding: 'utf8', env: process.env });
	assert.equal(wrapped.status, 0, wrapped.stderr);
	assert.match(wrapped.stdout, /0\.0\.0-test/);
	assert.ok(!wrapped.stdout.includes(fakeKey) && !wrapped.stderr.includes(fakeKey));

	const taskRun = spawnSync(process.execPath, [wrapper, 'echo-env'], {
		encoding: 'utf8',
		env: { ...process.env, PI_MODELS_JSON: modelsJson, PI_DSH_BIN: fakeDsh },
	});
	assert.equal(taskRun.status, 0, taskRun.stderr);
	assert.match(taskRun.stdout, new RegExp(`key-len=${fakeKey.length}`));
	assert.ok(!taskRun.stdout.includes(fakeKey) && !taskRun.stderr.includes(fakeKey), 'Wrapper must never print the API key.');

	const before = environmentDigest('deepseek-dsh');
	process.env.DEEPSEEK_API_KEY = fakeKey;
	assert.notEqual(environmentDigest('deepseek-dsh'), before, 'DEEPSEEK_API_KEY presence must affect the digest.');
	assert.ok(!before.includes(fakeKey) && !environmentDigest('deepseek-dsh').includes(fakeKey));

	console.log('PASS: deepseek-dsh --json argv/parser/patch/sandbox, wrapper env injection without key leakage, digest presence-only.');
} finally {
	for (const [name, value] of [['PI_MODELS_JSON', saved.models], ['PI_DSH_BIN', saved.dsh], ['DEEPSEEK_API_KEY', saved.key]]) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	fs.rmSync(dir, { recursive: true, force: true });
}
