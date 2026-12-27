import assert from 'node:assert/strict';
import * as fs from 'node:fs';

const {
	claudeCliRouteEnabled,
	nativeHarnessRoute,
	nativeHarnessAccess,
	nativeHarnessAdapter,
} = await import('../native-host/model-routes.ts');
const { resolvePiLaunchToolPlan, resolveClaudeCliToolPlan } = await import('../src/runs/shared/child-tool-plan.ts');
const { SUBAGENT_CAPABILITY_CEILING_VERSION } = await import('../src/runs/shared/capability-ceiling.ts');

assert.deepEqual(nativeHarnessRoute('cursor/default'), { harness: 'cursor-cli', launch: 'external-cli' });
assert.equal(nativeHarnessRoute('cursor/default:high').harness, 'cursor-cli');
assert.deepEqual(nativeHarnessRoute('deepseek/deepseek-flash'), { harness: 'deepseek-dsh', launch: 'external-cli' });
assert.equal(nativeHarnessRoute('deepseek/deepseek-flash:medium').harness, 'deepseek-dsh');
assert.deepEqual(nativeHarnessRoute('openai-codex/gpt-6.1-sol'), { harness: 'codex-cli', launch: 'external-cli' });
assert.deepEqual(nativeHarnessRoute('anthropic/claude-opus-5.5'), { harness: 'claude-cli', launch: 'external-cli' });
assert.equal(nativeHarnessRoute('anthropic/claude-sonnet-5.5:max').harness, 'claude-cli');
assert.deepEqual(nativeHarnessRoute('openrouter/anthropic/claude-sonnet-5.5'), { harness: 'pi-sdk', launch: 'pi-model' });
assert.equal(nativeHarnessRoute('openrouter/anthropic/claude-sonnet-5.5:max').harness, 'pi-sdk');
assert.deepEqual(nativeHarnessRoute('openai/gpt-6.1-sol'), { harness: 'pi-sdk', launch: 'pi-model' });
assert.deepEqual(nativeHarnessRoute('scnet/deepseek-flash'), { harness: 'pi-sdk', launch: 'pi-model' });
assert.equal(nativeHarnessRoute('deepseek/deepseek-v4-flash').harness, 'deepseek-dsh');

assert.equal(nativeHarnessAccess(['read', 'edit']), 'workspace-write');
assert.equal(nativeHarnessAccess(['read', 'grep']), 'read-only');
assert.equal(nativeHarnessAccess(undefined), 'workspace-write', 'Absent tools inherit Pi write defaults');
assert.equal(nativeHarnessAccess(undefined, { excludeTools: ['edit', 'write', 'bash'] }), 'read-only');
assert.equal(nativeHarnessAccess(['read', 'edit'], { capabilityCeiling: { allowedTools: ['read'] } }), 'read-only');

assert.equal(nativeHarnessAdapter({ harness: 'cursor-cli', launch: 'external-cli' }, 'read-only'), 'cursor-agent');
assert.equal(nativeHarnessAdapter({ harness: 'cursor-cli', launch: 'external-cli' }, 'workspace-write'), 'cursor-agent-writer');
assert.equal(nativeHarnessAdapter({ harness: 'codex-cli', launch: 'external-cli' }, 'read-only'), 'codex-exec');
assert.equal(nativeHarnessAdapter({ harness: 'codex-cli', launch: 'external-cli' }, 'workspace-write'), 'codex-exec-writer');
assert.equal(nativeHarnessAdapter({ harness: 'pi-sdk', launch: 'pi-model' }, 'read-only'), undefined);
assert.equal(nativeHarnessAdapter({ harness: 'deepseek-dsh', launch: 'external-cli' }, 'read-only'), 'deepseek-dsh');
assert.equal(nativeHarnessAdapter({ harness: 'deepseek-dsh', launch: 'external-cli' }, 'workspace-write'), 'deepseek-dsh-writer');
assert.equal(nativeHarnessAdapter({ harness: 'claude-cli', launch: 'external-cli' }, 'read-only'), 'claude-code');
assert.equal(nativeHarnessAdapter({ harness: 'claude-cli', launch: 'external-cli' }, 'workspace-write'), 'claude-code-writer');

// Step ceiling allowing read+edit with inherited read-only must select the read-only adapter.
{
	const stepCeiling = {
		version: SUBAGENT_CAPABILITY_CEILING_VERSION,
		allowedTools: ['read', 'edit'],
		denyExtensions: false,
		sources: ['step'],
	};
	const inheritedCeiling = {
		version: SUBAGENT_CAPABILITY_CEILING_VERSION,
		allowedTools: ['read'],
		denyExtensions: false,
		sources: ['inherited'],
	};
	const plan = resolvePiLaunchToolPlan({
		tools: ['read', 'edit'],
		capabilityCeiling: stepCeiling,
		inheritedCapabilityCeiling: inheritedCeiling,
	});
	const access = nativeHarnessAccess(
		plan.explicitToolAllowlist ? plan.effectiveToolAllowlist : undefined,
		{ excludeTools: plan.excludeTools, capabilityCeiling: plan.capabilityCeiling },
	);
	assert.equal(access, 'read-only', 'Intersected plan must not widen an inherited read-only ceiling');
	assert.equal(
		nativeHarnessAdapter({ harness: 'codex-cli', launch: 'external-cli' }, access),
		'codex-exec',
		'Inherited read-only ceiling selects the read-only adapter',
	);
	const runnerSource = fs.readFileSync(new URL('../src/runs/background/subagent-runner.ts', import.meta.url), 'utf8');
	assert.match(runnerSource, /resolvedTaskToolPlan\.capabilityCeiling/, 'Native access must use the intersected plan ceiling');
	assert.match(runnerSource, /!resolvedTaskToolPlan[\s\S]{0,80}\? "read-only"/, 'Missing plan must fail closed to read-only');
}

{
	const { resolveClaudeCodeLaunch, mapClaudeCliModelId, translateClaudeToolPlan, CLAUDE_SUPERVISOR_ALLOWED_TOOL } = await import('../src/runs/shared/claude-code-adapter.ts');
	assert.equal(mapClaudeCliModelId('claude-opus-5.5'), 'claude-opus-5-5');
	const launch = resolveClaudeCodeLaunch({ adapter: 'claude-code', command: 'claude', model: 'claude-opus-5.5' });
	assert.equal(launch.args.filter((arg) => arg === '--model').length, 1);
	assert.equal(launch.args[launch.args.indexOf('--model') + 1], 'claude-opus-5-5');
	assert.equal(launch.args[launch.args.indexOf('--tools') + 1], '');
	assert.equal(launch.args.includes('--allowedTools'), false, 'Direct profile must not emit --allowedTools');
	assert.equal(launch.supervisor, undefined);
	const writer = resolveClaudeCodeLaunch({ adapter: 'claude-code-writer', command: 'claude' });
	assert.equal(writer.args[writer.args.indexOf('--tools') + 1], 'Read,Write,Edit,Glob,Grep');
	assert.equal(writer.args[writer.args.indexOf('--permission-mode') + 1], 'acceptEdits');
	const omitted = resolveClaudeCodeLaunch({ adapter: 'claude-code', command: 'claude' });
	assert.equal(omitted.args.includes('--model'), false, 'Omitted model must not invent a --model default');
	const runnerSource = fs.readFileSync(new URL('../src/runs/background/subagent-runner.ts', import.meta.url), 'utf8');
	assert.match(runnerSource, /adapter\.startsWith\("claude"\)/, 'Native routing must map claude adapters to the claude command');
	assert.match(runnerSource, /resolveClaudeCodeLaunch\(\{[\s\S]*modelPassthrough/, 'Claude launch must receive modelPassthrough like cursor/codex');
	assert.match(runnerSource, /toolPlan:\s*claudeToolPlan|claudeToolPlan \? \{ toolPlan/, 'Routed Claude must pass the resolved toolPlan');

	const reviewer = translateClaudeToolPlan({ tools: ['read', 'grep', 'find', 'ls', 'contact_supervisor'], requiredTools: ['read', 'grep', 'find', 'ls'] });
	assert.deepEqual(reviewer.builtinTools, ['Read', 'Grep', 'Glob']);
	assert.equal(reviewer.supervisor, true);
	const reviewerLaunch = resolveClaudeCodeLaunch({
		adapter: 'claude-code',
		command: 'claude',
		toolPlan: { tools: ['read', 'grep', 'find', 'ls', 'contact_supervisor'], requiredTools: ['read', 'grep', 'find', 'ls'] },
	});
	assert.equal(reviewerLaunch.args[reviewerLaunch.args.indexOf('--tools') + 1], 'Read,Grep,Glob');
	assert.equal(reviewerLaunch.args[reviewerLaunch.args.indexOf('--allowedTools') + 1], 'Read,Grep,Glob');
	assert.equal(reviewerLaunch.args[reviewerLaunch.args.indexOf('--permission-mode') + 1], 'dontAsk');
	assert.equal(reviewerLaunch.supervisor, true);
	assert.equal(reviewerLaunch.args.includes(CLAUDE_SUPERVISOR_ALLOWED_TOOL), false, 'Adapter leaves MCP allowlist injection to bind');

	const oracle = resolveClaudeCodeLaunch({
		adapter: 'claude-code-writer',
		command: 'claude',
		toolPlan: { tools: ['read', 'grep', 'find', 'ls', 'bash'], requiredTools: ['read', 'grep', 'find', 'ls', 'bash'] },
	});
	assert.equal(oracle.args[oracle.args.indexOf('--tools') + 1], 'Read,Grep,Glob,Bash');
	assert.equal(oracle.args[oracle.args.indexOf('--allowedTools') + 1], 'Read,Grep,Glob,Bash');
	assert.equal(oracle.supervisor, undefined, 'Oracle without contact_supervisor must not request MCP');
	for (const tool of ['Write', 'Edit']) assert.equal(oracle.args[oracle.args.indexOf('--tools') + 1].split(',').includes(tool), false);

	const editOnly = resolveClaudeCodeLaunch({
		adapter: 'claude-code-writer',
		command: 'claude',
		toolPlan: { tools: ['edit'], requiredTools: ['edit'] },
	});
	assert.equal(editOnly.args[editOnly.args.indexOf('--tools') + 1], 'Edit');
	const empty = resolveClaudeCodeLaunch({
		adapter: 'claude-code',
		command: 'claude',
		toolPlan: { tools: [], requiredTools: [] },
	});
	assert.equal(empty.args[empty.args.indexOf('--tools') + 1], '');
	assert.equal(empty.args.includes('--allowedTools'), false);
	assert.throws(
		() => translateClaudeToolPlan({ tools: ['powershell'], requiredTools: ['powershell'] }),
		/powershell/,
	);
	const supervised = resolveClaudeCodeLaunch({ adapter: 'claude-code', command: 'claude', supervisor: true });
	assert.ok(supervised.environment.allowlist.includes('MCP_TIMEOUT'));
	assert.ok(Number(supervised.environment.values?.MCP_TIMEOUT) > 30000, 'supervisor MCP must outlast Claude\'s 30s connect default');
	assert.equal(resolveClaudeCodeLaunch({ adapter: 'claude-code', command: 'claude' }).environment.values, undefined);
	const delegating = translateClaudeToolPlan({ tools: ['read', 'bash', 'subagent'], requiredTools: ['read', 'bash', 'subagent'] });
	assert.deepEqual(delegating.builtinTools, ['Read', 'Bash', 'Agent'], 'Pi subagent maps to Claude Code Agent');
	assert.deepEqual(delegating.unsupported, []);
	const optionalUnsupported = translateClaudeToolPlan({ tools: ['read', 'powershell'], requiredTools: ['read'] });
	assert.deepEqual(optionalUnsupported.unsupported, ['powershell']);
	assert.deepEqual(optionalUnsupported.builtinTools, ['Read']);
}


{
	const host = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'];
	for (const excluded of ['write', 'edit', 'read']) {
		const plan = resolvePiLaunchToolPlan({ excludeTools: [excluded], hostAvailableBuiltins: host });
		assert.equal(plan.explicitToolAllowlist, false);
		const routed = resolveClaudeCliToolPlan(plan, host);
		assert.equal(routed.tools.includes(excluded), false, `inherited exclude ${excluded} must drop from Claude plan`);
		assert.ok(routed.tools.includes('bash'), 'inherited defaults must keep bash');
		const adapter = nativeHarnessAdapter(
			nativeHarnessRoute('anthropic/claude-opus-5.5'),
			nativeHarnessAccess(undefined, { excludeTools: plan.excludeTools, capabilityCeiling: plan.capabilityCeiling }),
		);
		const { resolveClaudeCodeLaunch } = await import('../src/runs/shared/claude-code-adapter.ts');
		const launch = resolveClaudeCodeLaunch({ adapter, command: 'claude', toolPlan: routed });
		const tools = launch.args[launch.args.indexOf('--tools') + 1].split(',').filter(Boolean);
		const mapped = { write: 'Write', edit: 'Edit', read: 'Read' }[excluded];
		assert.equal(tools.includes(mapped), false, `CLI argv must not include excluded ${mapped}`);
		assert.ok(tools.includes('Bash'), 'CLI argv must keep Bash from Pi defaults');
	}
	const noExclude = resolveClaudeCliToolPlan(resolvePiLaunchToolPlan({ hostAvailableBuiltins: host }), host);
	const { resolveClaudeCodeLaunch } = await import('../src/runs/shared/claude-code-adapter.ts');
	const writerDefaults = resolveClaudeCodeLaunch({ adapter: 'claude-code-writer', command: 'claude' });
	assert.equal(writerDefaults.args[writerDefaults.args.indexOf('--tools') + 1], 'Read,Write,Edit,Glob,Grep');
	const routedNoExclude = resolveClaudeCodeLaunch({
		adapter: 'claude-code-writer',
		command: 'claude',
		toolPlan: noExclude,
	});
	const routedTools = routedNoExclude.args[routedNoExclude.args.indexOf('--tools') + 1].split(',');
	assert.ok(routedTools.includes('Bash'), 'routed inherited defaults must not lose Bash to writer profile defaults');
	assert.ok(routedTools.includes('Write') && routedTools.includes('Edit'));
	const ceiling = resolveClaudeCliToolPlan(
		resolvePiLaunchToolPlan({
			excludeTools: ['write'],
			hostAvailableBuiltins: host,
			capabilityCeiling: {
				version: SUBAGENT_CAPABILITY_CEILING_VERSION,
				allowedTools: ['read', 'grep', 'find', 'ls', 'bash'],
				denyExtensions: false,
				sources: ['test'],
			},
		}),
		host,
	);
	assert.deepEqual(new Set(ceiling.tools), new Set(['read', 'grep', 'find', 'ls', 'bash']));
	const explicit = resolveClaudeCliToolPlan(
		resolvePiLaunchToolPlan({ tools: ['read', 'grep', 'find', 'ls', 'contact_supervisor'], hostAvailableBuiltins: host }),
		host,
	);
	assert.deepEqual(explicit.tools, ['read', 'grep', 'find', 'ls', 'contact_supervisor']);
	assert.ok(explicit.requiredTools.includes('read'));
	const direct = resolveClaudeCodeLaunch({ adapter: 'claude-code', command: 'claude' });
	assert.equal(direct.args[direct.args.indexOf('--tools') + 1], '');
	assert.equal(direct.args.includes('--allowedTools'), false);
}

{
	const { createClaudeCodeJsonlParser, CLAUDE_SUPERVISOR_MCP_SERVER, CLAUDE_SUPERVISOR_ALLOWED_TOOL } = await import('../src/runs/shared/claude-code-adapter.ts');
	const required = { requiredMcpServers: [CLAUDE_SUPERVISOR_MCP_SERVER], requiredMcpTools: [CLAUDE_SUPERVISOR_ALLOWED_TOOL] };
	const success = { type: 'result', subtype: 'success', is_error: false, result: 'SHOULD_FAIL' };
	const connected = { name: 'pi_supervisor', status: 'connected' };
	for (const tools of [undefined, null, 'not-array', [], ['Read'], [{ name: 'other' }]]) {
		const parser = createClaudeCodeJsonlParser(required);
		const init = { type: 'system', subtype: 'init', model: 'x', mcp_servers: [connected] };
		if (tools !== undefined) init.tools = tools;
		assert.throws(() => {
			parser.parseLine(JSON.stringify(init));
			parser.parseLine(JSON.stringify(success));
		}, /did not expose required MCP tool/);
		assert.equal(parser.finish()?.state, undefined);
	}
	const ok = createClaudeCodeJsonlParser(required);
	ok.parseLine(JSON.stringify({
		type: 'system', subtype: 'init', model: 'x',
		mcp_servers: [connected],
		tools: [CLAUDE_SUPERVISOR_ALLOWED_TOOL, 'Read'],
	}));
	ok.parseLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'OK-TOOL' }));
	assert.deepEqual(ok.finish(), { state: 'completed', output: 'OK-TOOL' });
}

// The Claude Code CLI route is on unless PI_SUBAGENTS_CLAUDE_CLI_ROUTE=0 (upstream's test setup turns it off).
assert.equal(claudeCliRouteEnabled({}), true);
assert.equal(claudeCliRouteEnabled({ PI_SUBAGENTS_CLAUDE_CLI_ROUTE: '1' }), true);
assert.equal(claudeCliRouteEnabled({ PI_SUBAGENTS_CLAUDE_CLI_ROUTE: '0' }), false);

console.log('PASS: claudeCliRouteEnabled switch, nativeHarnessRoute provider table, thinking-suffix strip, undeclared→pi-sdk, access/adapter mapping, anthropic→claude-cli, Claude --model dash mapping, exact tool ceilings, intersected ceiling fail-closed');
