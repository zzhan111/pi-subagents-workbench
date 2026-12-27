import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('..', import.meta.url));

test('the supervisor server starts from a checkout that Pi installed without peer packages', () => {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'supervisor-layout-')));
	try {
		// `pi install git:` installs dependencies only; the README adds the native host's own packages.
		for (const name of ['src', 'native-host']) fs.cpSync(path.join(repo, name), path.join(root, name), { recursive: true, filter: (file) => path.basename(file) !== 'node_modules' });
		for (const name of ['package.json', 'runner-peer-preload.mjs', 'runner-peer-loader.mjs']) fs.copyFileSync(path.join(repo, name), path.join(root, name));
		fs.mkdirSync(path.join(root, 'node_modules/@js-temporal'), { recursive: true });
		for (const name of Object.keys(JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).dependencies)) fs.symlinkSync(path.join(repo, 'node_modules', name), path.join(root, 'node_modules', name));
		fs.symlinkSync(path.join(repo, 'native-host/node_modules'), path.join(root, 'native-host/node_modules'));
		const channelDir = path.join(root, 'channel');
		fs.mkdirSync(channelDir, { mode: 0o700 });
		const owner = path.join(channelDir, 'owner.json');
		fs.writeFileSync(owner, JSON.stringify({ channelDir, runId: 'run', agent: 'agent', childIndex: 0, orchestratorSessionId: 'parent' }), { mode: 0o600 });
		const requests = [{ id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }, { id: 2, method: 'tools/list' }];
		const ran = spawnSync(process.execPath, ['--experimental-strip-types', path.join(root, 'native-host/codex-supervisor-mcp.mjs'), owner], { input: requests.map((request) => JSON.stringify({ jsonrpc: '2.0', ...request }) + '\n').join(''), encoding: 'utf8', timeout: 60_000 });
		assert.equal(ran.status, 0, ran.stderr);
		assert.match(ran.stdout, /"name":"contact_supervisor"/);
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});
