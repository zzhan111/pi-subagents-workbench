#!/usr/bin/env node
import { writeFileSync } from "node:fs";

const log = process.env.PI_WORKBENCH_HERDR_LOG;
const args = process.argv.slice(2);
if (log) writeFileSync(log, JSON.stringify({ args, env: {
	HERDR_ENV: process.env.HERDR_ENV,
	HERDR_PANE_ID: process.env.HERDR_PANE_ID,
	HERDR_TAB_ID: process.env.HERDR_TAB_ID,
	HERDR_WORKSPACE_ID: process.env.HERDR_WORKSPACE_ID,
} }) + "\n", { flag: "a", mode: 0o600 });

if (args[0] === "pane" && args[1] === "get") {
	const paneId = args[2];
	process.stdout.write(JSON.stringify({
		result: {
			pane: {
				pane_id: paneId,
				tab_id: process.env.HERDR_TAB_ID,
				workspace_id: process.env.HERDR_WORKSPACE_ID,
				terminal_id: "term-stub",
			},
		},
	}));
	process.exit(0);
}

process.stdout.write(JSON.stringify({ error: { message: `stub-herdr unsupported: ${args.join(" ")}` } }));
process.exit(1);
