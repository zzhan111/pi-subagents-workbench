#!/usr/bin/env node
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const modelsPath = process.env.PI_MODELS_JSON || path.join(os.homedir(), ".pi/agent/models.json");
const dshBin = process.env.PI_DSH_BIN || path.join(os.homedir(), ".local/share/pi-deepseek-harness/venv/bin/dsh");

function fail(message) {
	console.error(message);
	process.exit(1);
}

try {
	fs.accessSync(dshBin, fs.constants.X_OK);
} catch {
	fail(`DeepSeek Harness binary is missing or not executable: ${dshBin}`);
}

let models;
try {
	models = JSON.parse(fs.readFileSync(modelsPath, "utf8"));
} catch (error) {
	fail(`Unable to read Pi models.json at ${modelsPath}: ${error instanceof Error ? error.message : String(error)}`);
}

const provider = models?.providers?.deepseek;
if (!provider || typeof provider !== "object") fail(`Pi models.json has no providers.deepseek (${modelsPath}).`);
const apiKey = provider.apiKey;
if (typeof apiKey !== "string" || !apiKey.trim() || apiKey.startsWith("$") || apiKey.startsWith("!")) {
	fail("providers.deepseek.apiKey must be a literal value in models.json; refusing to launch dsh.");
}

// dsh uses a different endpoint protocol from Pi's OpenAI-compatible baseUrl; only an explicit
// DEEPSEEK_BASE_URL override is applicable.
const env = { ...process.env, DEEPSEEK_API_KEY: apiKey };

const child = spawn(dshBin, process.argv.slice(2), { stdio: "inherit", env });
child.on("error", (error) => {
	console.error(`Failed to spawn dsh: ${error.message}`);
	process.exit(1);
});
child.on("exit", (code, signal) => {
	if (signal) {
		process.kill(process.pid, signal);
		return;
	}
	process.exit(code ?? 1);
});
