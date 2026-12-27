// Claude Code hook used only by interactive workbench panes. It copies the hook event to the
// run-owned event file and refuses permission prompts, because nobody is asked in a child pane.
import { appendFileSync } from "node:fs";
let text = "";
for await (const chunk of process.stdin) text += chunk;
const event = JSON.parse(text);
const { tool_input: input, ...rest } = event;
const summary = input && typeof input === "object" ? Object.values(input).find((value) => typeof value === "string") : undefined;
appendFileSync(process.argv[2], JSON.stringify({ ...rest, ...(summary ? { tool_summary: summary.slice(0, 200) } : {}) }) + "\n", { mode: 0o600 });
if (event.hook_event_name === "PermissionRequest") {
	process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "This delegated run cannot ask for permission; the tool stays denied." } } }));
}
