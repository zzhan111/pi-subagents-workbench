import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { peerPaths } from "./peer-paths.mjs";
process.env.JITI_ALIAS = JSON.stringify(peerPaths);
process.env.PI_ASYNC_NATIVE_RUNNER = "1";
await import("../runner-peer-preload.mjs");

const [descriptorPath, materializerPath] = process.argv.slice(2);
if (!descriptorPath || !isAbsolute(descriptorPath) || materializerPath && !isAbsolute(materializerPath)) throw new Error("Usage: node --experimental-strip-types native-host/entry.mjs <absolute-owner-descriptor> [trusted-test-materializer]");
const { default: materialize } = await import(materializerPath ? pathToFileURL(materializerPath).href : "./production-session.ts");
if (typeof materialize !== "function") throw new Error("Host materializer must export a function returning the resolved launch, not serialized closures.");
const { createInteractiveChildSessionFactory } = await import("./interactive-host.ts");
const { serveLocalChildSession, LocalChildOwnerUnavailableError } = await import("../src/runs/shared/local-child-bridge.ts");
let context;
const factory = createInteractiveChildSessionFactory(async () => {
	if (!context) throw new Error("Native host has no authenticated owner.");
	await context.requestShutdown();
});
try {
	await serveLocalChildSession(descriptorPath, async (invocation, hostContext) => {
		context = hostContext;
		return materializerPath ? factory.create(await materialize(invocation)) : materialize(invocation, hostContext, factory);
	});
} catch (error) {
	if (!(error instanceof LocalChildOwnerUnavailableError)) throw error;
	console.error(error.message);
	process.exitCode = 1;
} finally {
	await factory.dispose();
}
