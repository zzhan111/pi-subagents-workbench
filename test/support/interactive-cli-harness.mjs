// Runs one interactive child on the pseudo-terminal that `script` provides, and saves its result.
import fs from 'node:fs';
import { peerPaths } from '../../native-host/peer-paths.mjs';
process.env.JITI_ALIAS = JSON.stringify(peerPaths);
await import('../../runner-peer-preload.mjs');
const { runInteractiveCli, InteractiveUnavailable } = await import('../../native-host/cli-interactive.ts');
const config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
let request;
const result = await runInteractiveCli({
	...config.input,
	registerStop: (stop) => { if (config.request === 'stop') request = stop; },
	registerTimeout: (stop) => { if (config.request === 'timeout') request = stop; },
	onProcess: (value) => fs.writeFileSync(config.processFile, JSON.stringify(value)),
}, { ...config.options, onThread: (thread) => fs.writeFileSync(`${config.processFile}.thread`, thread), ...(config.request ? (() => { setTimeout(() => request?.(), 700); return {}; })() : {}) })
	.catch((error) => ({ unavailable: error instanceof InteractiveUnavailable, message: error.message }));
fs.writeFileSync(config.resultFile, JSON.stringify(result));
