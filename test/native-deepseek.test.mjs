import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { peerPaths } from '../native-host/peer-paths.mjs';

process.env.JITI_ALIAS = JSON.stringify(peerPaths);
process.env.PI_ASYNC_NATIVE_RUNNER = '1';
process.env.PI_OFFLINE = '1';
const scratch = mkdtempSync(join(tmpdir(), 'native-deepseek-'));
process.env.PI_CODING_AGENT_DIR = scratch;
process.env.DEEPSEEK_API_KEY = 'literal-test-key-not-a-credential';
await import('../runner-peer-preload.mjs');
const sdk = await import(pathToFileURL(peerPaths['@earendil-works/pi-coding-agent']).href);
const { captureProviderContract, verifyProviderContract, nativeModel } = await import('../native-host/provider-contract.ts');
const model = {id:'deepseek-flash', name:'Flash fixture', reasoning:false, input:['text'], contextWindow:128000, maxTokens:4096, cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
writeFileSync(join(scratch,'models.json'), JSON.stringify({providers:{deepseek:{baseUrl:'https://api.deepseek.com',api:'openai-completions',apiKey:'$DEEPSEEK_API_KEY',models:[model]}}}));
writeFileSync(join(scratch,'auth.json'), JSON.stringify({'openai-codex':{type:'api_key',key:'literal-codex-test-key-not-a-credential'}}));
const source = new sdk.ModelRegistry(await sdk.ModelRuntime.create());
for (const ref of ['deepseek/deepseek-flash:medium','openai-codex/gpt-6.1-sol:high']) {
 const contract = await captureProviderContract(source, ref);
 const registry = await verifyProviderContract(contract, false);
 const resolved = nativeModel(registry, ref);
 assert.equal(`${resolved.provider}/${resolved.id}`,contract.modelRef);
 assert.deepEqual(resolved, contract.model);
 if (resolved.provider === 'deepseek') {
  assert.equal(contract.environment.DEEPSEEK_API_KEY,process.env.DEEPSEEK_API_KEY);
  const auth = await registry.getApiKeyAndHeaders(resolved);
  assert.equal(auth.ok,true);
  await assert.rejects(verifyProviderContract({...contract,authDigest:'tampered'},false),/equivalence/);
  await assert.rejects(verifyProviderContract({...contract,model:{...contract.model,baseUrl:'https://other.invalid'}},false),/equivalence/);
 }
}
assert.throws(()=>nativeModel(source,'scnet/deepseek-flash'),/supports/);
assert.throws(()=>nativeModel(source,'deepseek/deepseek-v4-flash'),/not registered|Native model/);
console.log('PASS: exact DeepSeek/Codex model/config/auth reconstruction, environment propagation and mismatch rejection; zero model calls');
