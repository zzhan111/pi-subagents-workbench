import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { peerPaths } from '../native-host/peer-paths.mjs';

process.env.JITI_ALIAS = JSON.stringify(peerPaths);
process.env.PI_ASYNC_NATIVE_RUNNER = '1';
delete process.env.PI_NATIVE_WORKBENCH_DIR;
process.env.PI_OFFLINE = '1';
const scratch = mkdtempSync(join(tmpdir(), 'native-openai-'));
process.env.PI_CODING_AGENT_DIR = scratch;
process.env.OPENAI_API_KEY = '';
const deepseekModel = {id:'deepseek-flash', name:'Flash fixture', reasoning:false, input:['text'], contextWindow:128000, maxTokens:4096, cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
const cursorModel = {id:'default', name:'Auto', reasoning:false, input:['text'], contextWindow:128000, maxTokens:4096, cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
writeFileSync(join(scratch,'models.json'), JSON.stringify({providers:{
 deepseek:{baseUrl:'https://api.deepseek.com',api:'openai-completions',apiKey:'$DEEPSEEK_API_KEY',models:[deepseekModel]},
 cursor:{baseUrl:'https://api.cursor.invalid',api:'openai-completions',apiKey:'$CURSOR_API_KEY',models:[cursorModel]},
}}));
writeFileSync(join(scratch,'auth.json'), JSON.stringify({
 openai:{type:'api_key',key:'literal-openai-test-key-not-a-credential'},
 'openai-codex':{type:'api_key',key:'literal-codex-test-key-not-a-credential'},
}));
process.env.CURSOR_API_KEY = 'literal-cursor-test-key-not-a-credential';
await import('../runner-peer-preload.mjs');
const sdk = await import(pathToFileURL(peerPaths['@earendil-works/pi-coding-agent']).href);
const { captureProviderContract, verifyProviderContract, nativeModel, nativeModelRef, nativeModelRoute } = await import('../native-host/provider-contract.ts');
const { buildInProcessChildLaunch, createReportedChildSessionInput } = await import('../src/runs/shared/child-launch.ts');
const { default: nativeBackend } = await import('../native-host/backend.ts');

assert.equal(nativeModelRef('openai/gpt-5.5'), 'openai/gpt-5.5');
assert.equal(nativeModelRef('openai/gpt-5.5:high'), 'openai/gpt-5.5');
assert.equal(nativeModelRoute('openai/gpt-5.5'), 'sdk');
assert.equal(nativeModelRef('openai/gpt-6.1-sol:high'), 'openai/gpt-6.1-sol');
assert.equal(nativeModelRoute('openai/gpt-6.1-sol'), 'sdk');
assert.equal(nativeModelRoute('deepseek/deepseek-flash:medium'), 'deepseek-dsh');
assert.equal(nativeModelRoute('openai-codex/gpt-6.1-sol'), 'codex-cli');
assert.equal(nativeModelRoute('cursor/default'), 'cursor-cli');
assert.equal(nativeModelRoute('anthropic/claude-opus-5.5'), 'claude-cli');
assert.equal(nativeModelRoute('anthropic/claude-sonnet-5.5:max'), 'claude-cli');
assert.equal(nativeModelRef('anthropic/claude-opus-5.5:max'), 'anthropic/claude-opus-5.5');
assert.equal(nativeModelRoute('openrouter/anthropic/claude-sonnet-5.5'), 'sdk');
assert.equal(nativeModelRef('openrouter/anthropic/claude-sonnet-5.5:max'), 'openrouter/anthropic/claude-sonnet-5.5');
assert.equal(nativeModelRef('github-copilot/claude-sonnet-5.5'), 'github-copilot/claude-sonnet-5.5');
for (const ref of ['openai/', '', 'not-a-ref']) {
 assert.throws(() => nativeModelRef(ref), /Invalid native model ref/u, ref);
}
for (const ref of ['openai/gpt-5.5-pro', 'openai/gpt-5.4', 'openai/gpt-6-astra']) {
 assert.throws(() => nativeModelRef(ref), /supports/u, ref);
}
assert.equal(nativeModelRef('deepseek/deepseek-flash'), 'deepseek/deepseek-flash');
assert.equal(nativeModelRef('openai-codex/gpt-6.1-sol'), 'openai-codex/gpt-6.1-sol');

const apiKeySource = new sdk.ModelRegistry(await sdk.ModelRuntime.create());
for (const modelRef of ['openai/gpt-5.5', 'openai/gpt-6.1-sol']) {
 const contract = await captureProviderContract(apiKeySource, `${modelRef}:high`);
 assert.equal(contract.modelRef, modelRef);
 assert.equal(contract.sdkVersion, '1.12.0');
 await assert.rejects(verifyProviderContract({ ...contract, sdkVersion: '1.4.0' }, false), /implementation revision differs/u);
 const registry = await verifyProviderContract(contract, false);
 const resolved = nativeModel(registry, modelRef);
 assert.equal(resolved.provider, 'openai');
 assert.equal(resolved.id, modelRef.split('/')[1]);
 assert.deepEqual(resolved, contract.model);
 const auth = await registry.getApiKeyAndHeaders(resolved);
 assert.equal(auth.ok, true);
 assert.equal(auth.apiKey, 'literal-openai-test-key-not-a-credential');
 await assert.rejects(verifyProviderContract({ ...contract, authDigest: 'tampered' }, false), /equivalence/u);
 await assert.rejects(verifyProviderContract({ ...contract, model: { ...contract.model, id: 'gpt-5.4' } }, false), /equivalence/u);
}

writeFileSync(join(scratch, 'auth.json'), JSON.stringify({
 openai: { type: 'oauth', access: 'literal-oauth-access-not-a-credential', refresh: 'literal-refresh-not-a-credential', expires: Date.now() + 3600000 },
 'openai-codex': { type: 'api_key', key: 'literal-codex-test-key-not-a-credential' },
}));
const source = new sdk.ModelRegistry(await sdk.ModelRuntime.create());
for (const modelRef of ['openai/gpt-5.5', 'openai/gpt-6.1-sol']) {
 const oauthContract = await captureProviderContract(source, modelRef);
 const oauthRegistry = await verifyProviderContract(oauthContract, false);
 const model = nativeModel(oauthRegistry, modelRef);
 assert.equal(model.provider, 'openai');
 assert.equal(model.id, modelRef.split('/')[1]);
 assert.equal((await oauthRegistry.getApiKeyAndHeaders(model)).apiKey, 'literal-oauth-access-not-a-credential');
}

const pane = { pane_id: 'pane-orchestrator', terminal_id: 'terminal-orchestrator', tab_id: 'tab-owned', workspace_id: 'workspace-owned' };
const herdrBin = join(scratch, 'fake-herdr');
writeFileSync(herdrBin, `#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ result: { pane: ${JSON.stringify(pane)} } }));\n`);
chmodSync(herdrBin, 0o755);
process.env.HERDR_BIN_PATH = herdrBin;
process.env.HERDR_PANE_ID = pane.pane_id;
process.env.HERDR_TAB_ID = pane.tab_id;
process.env.HERDR_WORKSPACE_ID = pane.workspace_id;
process.env.DEEPSEEK_API_KEY = 'literal-deepseek-test-key-not-a-credential';

function admission(model, agent, childIndex) {
 const built = buildInProcessChildLaunch({
  cwd: scratch, host: 'parent', sessionEnabled: false, model,
  childAgentName: agent, childIndex, runId: 'native-openai-admission', parentSessionId: 'native-openai-owner',
  tools: ['read', 'subagent'], inheritProjectContext: false, inheritGlobalContext: false, inheritSkills: false,
  systemPrompt: 'literal original policy', systemPromptMode: 'replace', maxSubagentDepth: 2,
 });
 const launch = createReportedChildSessionInput(built, { writeStderrLine() {} });
 launch.parentProviderRegistry = source;
 return { invocation: { instanceId: `native-openai-admission-${childIndex}`, parentSessionId: 'native-openai-owner', runId: 'native-openai-admission', childIndex, agent }, launch };
}

const backend = nativeBackend();
await backend.preflight(admission('openai/gpt-5.5', 'reviewer', 0));
await backend.preflight(admission('openai/gpt-6.1-sol', 'reviewer', 5));
await assert.rejects(backend.preflight(admission('openai-codex/gpt-6.1-sol', 'reviewer', 2)), /codex-cli.*cannot be hosted by a Pi SDK child/su);
await assert.rejects(backend.preflight(admission('cursor/default', 'reviewer', 6)), /cursor-cli.*cannot be hosted by a Pi SDK child/su);
await assert.rejects(backend.preflight(admission('deepseek/deepseek-flash', 'reviewer', 1)), /deepseek-dsh.*cannot be hosted by a Pi SDK child/su);
await assert.rejects(backend.preflight(admission('openai/gpt-5.4', 'reviewer', 3)), /supports/u);
await assert.rejects(backend.preflight(admission('openai-codex/gpt-5.5', 'reviewer', 4)), /not registered|Native model|supports|codex-cli/u);
console.log('PASS: exact OpenAI gpt-5.5/gpt-6.1-sol admission, provider/config/auth equivalence, every external harness refused on the Pi SDK child path, unsupported-model rejection; zero model calls');
