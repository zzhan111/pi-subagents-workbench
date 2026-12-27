import { isAbsolute, dirname, join } from "node:path";
import { peerPaths } from "./peer-paths.mjs";
process.env.JITI_ALIAS = JSON.stringify(peerPaths);
await import("../runner-peer-preload.mjs");
const [descriptorPath] = process.argv.slice(2);
if (!descriptorPath || !isAbsolute(descriptorPath)) throw new Error("Expected absolute native CLI descriptor path.");
const { writePrivateAtomicJson } = await import("../src/shared/atomic-json.ts");
try {
	const { serveNativeCli } = await import("./cli-runner.ts");
	await serveNativeCli(descriptorPath);
} catch (error) {
	writePrivateAtomicJson(join(dirname(descriptorPath), "error.json"), { message: error instanceof Error ? error.message : String(error) });
	console.error(error);
	process.exitCode = 1;
}
