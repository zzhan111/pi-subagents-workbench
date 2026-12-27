import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveHostPeerAliases } from '../src/runs/background/runner-aliases.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const sdk = resolve(root, 'native-host/node_modules/@earendil-works/pi-coding-agent');
const manifest = JSON.parse(readFileSync(join(sdk, 'package.json'), 'utf8'));
assert.equal(manifest.version, '1.12.0');
const peers = resolveHostPeerAliases(sdk);
assert.deepEqual(peers.missing, []);
assert.ok(peers.aliases['@earendil-works/pi-agent-core']);
assert.equal(peers.aliases['@earendil-works/pi-agent-core/node'], undefined);
assert.equal(peers.aliases['@earendil-works/chord'], undefined);

// A real required export must still fail closed if its file is unavailable.
const temporary = mkdtempSync(join(tmpdir(), 'pi-peer-'));
try {
 const fake = join(temporary, 'package.json');
 for (const version of ['1.3.0', '1.4.0', '1.5.0']) {
  writeFileSync(fake, JSON.stringify({name: manifest.name, version, exports: {'.': './absent.js'}}));
  assert.ok(resolveHostPeerAliases(temporary).missing.includes(manifest.name));
 }
 // Upstream 0.91: chord is required only when the host manifest declares it.
 writeFileSync(fake, JSON.stringify({name: manifest.name, version: '9.0.0', exports: {'.': './absent.js'}}));
 assert.ok(!resolveHostPeerAliases(temporary).missing.includes('@earendil-works/chord'));
 assert.ok(resolveHostPeerAliases(temporary).missing.includes('@earendil-works/pi-agent-core/node'));
 writeFileSync(fake, JSON.stringify({name: manifest.name, version: '9.0.0', exports: {'.': './absent.js'}, dependencies: {'@earendil-works/chord': '*'}}));
 assert.ok(resolveHostPeerAliases(temporary).missing.includes('@earendil-works/chord'));
 // Run the actual detached entry graph, not just alias construction. A missing
 // config must be reached without import/peer failures, and cannot call a model.
 const absent = join(temporary, 'nonexistent-config.json');
 const result = spawnSync(process.execPath, ['--import', join(root, 'runner-peer-preload.mjs'), '--experimental-strip-types', join(root, 'src/runs/background/subagent-runner-bootstrap.ts'), absent], {
  cwd: root, encoding: 'utf8', timeout: 60000,
  env: {...process.env, JITI_ALIAS: JSON.stringify(peers.aliases), PI_ASYNC_NATIVE_RUNNER: '1', PI_CODING_AGENT_PACKAGE_ROOT: sdk, PI_PACKAGE_DIR: sdk, PI_CODING_AGENT_DIR: temporary, PI_TELEMETRY: '0', PI_OFFLINE: '1'},
 });
 assert.equal(result.error, undefined);
 assert.equal(result.status, 1, result.stderr);
 assert.ok(result.stderr.includes('Subagent runner error:'), result.stderr);
 assert.ok(result.stderr.includes(absent) && result.stderr.includes('ENOENT'), result.stderr);
 assert.ok(!existsSync(absent));
 console.log('PASS: real SDK 1.12.0 peers, fail-closed missing dependencies, actual runner bootstrap (zero model turns)');
} finally { rmSync(temporary, {recursive:true, force:true}); }
