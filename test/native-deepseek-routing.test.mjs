import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { peerPaths } from '../native-host/peer-paths.mjs';

process.env.JITI_ALIAS = JSON.stringify(peerPaths);
process.env.PI_ASYNC_NATIVE_RUNNER = '1';
await import('../runner-peer-preload.mjs');

const dir = fs.mkdtempSync(path.join(tmpdir(), 'pi-deepseek-routing-'));
const saved = {
	module: process.env.PI_SUBAGENT_LOCAL_BACKEND_MODULE,
	registry: process.env.PI_NATIVE_WORKBENCH_DIR,
};
let piFactoryCalls = 0;
const childSessions = {
	async create() {
		piFactoryCalls += 1;
		throw new Error('Pi child factory must not run when deepseek routes to deepseek-dsh.');
	},
	async dispose() {},
};

try {
	process.env.PI_NATIVE_WORKBENCH_DIR = dir;
	process.env.PI_SUBAGENT_LOCAL_BACKEND_MODULE = fileURLToPath(new URL('../native-host/backend.ts', import.meta.url));
	const foreignSupervisor = path.join(dir, 'native-supervisor-0-foreign-owner');
	fs.mkdirSync(foreignSupervisor, { recursive: true, mode: 0o700 });
	fs.writeFileSync(path.join(foreignSupervisor, 'marker'), 'peer-owned');
	const { runSingleStepInner } = await import('../src/runs/background/subagent-runner.ts');
	const result = await runSingleStepInner(
		{
			agent: 'reviewer',
			task: 'Read-only routing probe; report whether discount.js exists.',
			context: 'fresh',
			model: 'deepseek/deepseek-flash',
			tools: ['read'],
		},
		{
			placeholder: '{previous}',
			previousOutput: '',
			outputFile: path.join(dir, 'output.txt'),
			cwd: dir,
			id: 'deepseek-routing',
			flatIndex: 0,
			flatStepCount: 1,
			sessionEnabled: false,
			childSessions,
			// Missing parentSessionId forces native admission to fail after routing rewrites the runner.
		},
	);

	assert.equal(piFactoryCalls, 0, 'Routed deepseek must not call the Pi child-session factory.');
	assert.equal(result.runner?.adapter?.id, 'deepseek-dsh', 'Wiring must dispatch the dsh adapter, not a Pi SDK child.');
	assert.equal(result.exitCode, 1);
	assert.match(result.error ?? '', /Native CLI admission failed/);

	const leftovers = fs.readdirSync(dir).filter((name) =>
		name.includes('.dsh-patch') || name.includes('.dsh-home'));
	assert.deepEqual(leftovers, [], 'Admission failure must remove only this bind\'s dsh-patch/dsh-home temp dirs.');
	assert.ok(fs.existsSync(path.join(foreignSupervisor, 'marker')), 'Admission cleanup must not delete a pre-existing peer native-supervisor directory.');

	const runnerSource = fs.readFileSync(new URL('../src/runs/background/subagent-runner.ts', import.meta.url), 'utf8');
	assert.equal(runnerSource.includes('name.startsWith(`native-supervisor-${ctx.flatIndex}-`)'), false, 'Prefix scan of native-supervisor dirs must be removed.');

	piFactoryCalls = 0;
	const explicitPi = await runSingleStepInner(
		{
			agent: 'reviewer',
			task: 'Explicit Pi runner must still admit model routing.',
			context: 'fresh',
			model: 'deepseek/deepseek-flash',
			tools: ['read'],
			runner: { type: 'pi' },
		},
		{
			placeholder: '{previous}',
			previousOutput: '',
			outputFile: path.join(dir, 'output-pi.txt'),
			cwd: dir,
			id: 'deepseek-routing-pi',
			flatIndex: 1,
			flatStepCount: 1,
			sessionEnabled: false,
			childSessions,
		},
	);
	assert.equal(piFactoryCalls, 0, 'Explicit runner type pi must not skip routing into the Pi factory.');
	assert.equal(explicitPi.runner?.adapter?.id, 'deepseek-dsh', 'Explicit Pi runner still rewrites to deepseek-dsh.');
	assert.match(explicitPi.error ?? '', /Native CLI admission failed/);

	console.log('PASS: deepseek/deepseek-flash routes to deepseek-dsh; explicit pi runner included; Pi child factory unused; admission cleans owned temps without prefix scan.');
} finally {
	for (const [name, value] of [
		['PI_SUBAGENT_LOCAL_BACKEND_MODULE', saved.module],
		['PI_NATIVE_WORKBENCH_DIR', saved.registry],
	]) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	fs.rmSync(dir, { recursive: true, force: true });
}
