# pi-subagents-workbench

This repository is a fork of [pi-subagents](https://github.com/nicobailon/pi-subagents) by Nico Bailon, released under the MIT license. The fork is based on upstream **v0.91.0** (tag `v0.91.0`, commit `9b520c36`). Everything upstream ships is still here; the workbench is opt-in and stays off until a session runs `/workbench`.

The workbench changes were first written by zzhan111 as a patch against pi-subagents 0.68. This fork ports that patch to 0.91. Where upstream had since built the same thing, the fork uses upstream's version.

## What the workbench adds

- **`/workbench`**: opts the current Pi session into a native Herdr workbench without reloading. New children start in their own Herdr panes; children already running finish where they are.
- **`workbench_finish` tool and `/workbench-finish` command**: when the root task is done, the parent waits for owned children, scheduled launches and supervisor questions to finish, cleans up the panes it opened, and then asks the user whether to keep or disable workbench mode.
- **Native host** (`native-host/`): each child runs as a real interactive Pi session in its own Herdr pane (right split, then a grid). Ownership is recorded per pane, terminal and process, and cleanup only ever closes the exact pane it opened. The host is pinned to Pi SDK 1.12.0.
- **External CLI routing inside the workbench**: `deepseek/*` models run through the DeepSeek Harness (`dsh`) CLI, `openai-codex/*` through Codex, and `cursor/*` through Cursor Agent. Each of them gets a run-bound MCP supervisor, so `contact_supervisor` reaches the parent.
- **Each agent's own interface in its pane**: a Claude Code or Codex child opens that program's normal full interface, not a printout. The parent still gets the final answer, supervisor questions, stop, timeout and pane cleanup. See "Claude Code and Codex panes" below.
- **DeepSeek adapters**: `deepseek-dsh` and `deepseek-dsh-writer`, with code-owned safety profiles next to upstream's Codex, Cursor and Claude Code profiles.
- **Claude Code routing**: official Anthropic models run through the Claude Code CLI, which owns that login, with Pi's tool plan translated to Claude Code tools. This applies outside the workbench too (see "Behaviour changes" below).
- **Local child backend contract**: `PI_SUBAGENT_LOCAL_BACKEND_MODULE` selects a trusted backend module for local children; the contract is exported as `pi-subagents/local-child-backend`. See [docs/local-child-backend.md](docs/local-child-backend.md).
- **Model diversity in workflows**: `runs.all(items, { modelDiversity })` spreads parallel workflow children across different models.
- **Cursor model check**: before passing `--model` to Cursor Agent, the fork checks that `cursor-agent models` lists it, because Pi and Cursor name models differently.

## Claude Code and Codex panes

In the workbench these two children run in their own full interface, on the pane's terminal. You can watch, scroll, interrupt, or type a message to them. DeepSeek and Cursor children still show the transcript that the workbench prints from their event stream; their full interfaces have not been tried.

**When a child is done.** The host never reads the screen. Claude Code reports through hooks that the host passes for that one run; Codex through its session file. When a turn ends, the answer stays on screen for 2.5 seconds, then the host closes the program and the pane. A message you send in that time, or before the turn ends, continues the run, and the parent gets the later answer. A turn you interrupt waits five minutes for your next message and then fails. Closing the program yourself fails the run.

**What stays as it was with print and exec mode.**

- Tools, permission mode, sandbox, MCP servers, setting sources, model and effort come from the same launch. An option with no counterpart in the full interface refuses it.
- Nothing asks for permission. Claude Code keeps its launch mode and a hook denies any permission prompt, also after you change the mode in the pane. Codex runs with approvals off, inside the same sandbox.
- Your Codex configuration and rules are not read, and no session is saved, by either program. Codex gets a private home for the run under `~/.codex/tmp`, with links to your login, `AGENTS.md` and skills; it is removed afterwards.
- A run whose supervisor server did not connect fails.

**When you get the transcript instead.** If the full interface would first stop at a question of its own, or could not keep a limit, the child runs in print or exec mode as before and the pane says why in one line. That happens when:

- Claude Code has not finished its first-run setup, has not been told to trust the folder or to use `ANTHROPIC_API_KEY`, has hooks turned off or limited by managed settings, or has a `Stop` hook in your settings.
- Codex has no file login (`auth.json`), `CODEX_API_KEY` is set, or the project has its own `.codex` directory.
- The task is over 100 KB, or the program starts but does not take the task within 60 seconds. No turn has begun by then, so nothing runs twice. A program that reports nothing at all in that time fails the run instead, because it may have begun.

Set `PI_NATIVE_CLI_INTERFACE=transcript` before starting Pi to always get the transcript.

**What is different.**

- The task is a command-line argument of the program, so other users of the same machine can see it in the process list while the child runs. Print and exec mode read it from standard input. The instructions stay in private files.
- Codex's full interface has a few extra tools for its own thread list. The ones that start threads or create worktrees are off; the rest only see this run's private home.
- The log of an interactive run lists the steps in plain text, not the program's JSON events. Receipts say `paneInterface: "full"`.
- A `Stop` hook that comes from a Claude Code plugin cannot be seen beforehand. With plugins enabled the answer waits 8 seconds, so such a hook can continue the turn.

## Where upstream already did the job

These parts of the original patch were replaced by upstream 0.91 code:

- The Herdr pane allocation lock (upstream moved it to `placement-host.ts`; the fork keeps the original patch's 120 s timeout).
- Claude Code model and effort flags (upstream's `overrideArgs`).
- Finishing child slash commands before shutdown (upstream's `finishCommands`).
- Code-owned safety profiles for external CLIs (upstream's `EXTERNAL_CLI_ADAPTER_SAFETY`; the fork adds DeepSeek entries and the routed Claude and Cursor supervisor variants).
- Panes on the local machine (`machine: "local"` exists upstream; the workbench native host is a separate path that runs interactive Pi sessions in panes).
- The workbench system prompt note is now a structured system prompt section, like upstream's active-runs section.

## What was dropped

- The LLM completion-intent arbiter and the completion services a runner child retained for it. Upstream 0.91 removed the arbiter.
- Passing the host's built-in tool list (`hostAvailableBuiltins`) into tool plans. Upstream 0.91 removed that field.

## Behaviour changes compared with upstream

- Anthropic children run through the Claude Code CLI instead of Pi, also outside the workbench. Set `PI_SUBAGENTS_CLAUDE_CLI_ROUTE=0` to keep them on Pi outside the workbench; upstream's test setup does this, because those tests exercise the Pi path. A Fast request stays on Pi either way, so upstream's refusal for non-Responses models still applies.
- Codex and Cursor parsers ignore lifecycle events that arrive after the terminal event. A trailing error still fails the run.
- **Cursor trusts the working directory automatically.** Cursor Agent is launched with `--trust`, so it trusts the workspace for that run without asking, including a directory you have never trusted in Cursor. The receipt says so: `workspaceTrust: "explicit-per-run"` (upstream launches without `--trust` and records `"existing-required"`).
- Local CLI preflight probes may take up to 15 s (upstream allows 5 s), because real CLIs start slowly.
- A Herdr process row that has no `argv0` is identified by `argv[0]` (Herdr 0.9.1 sends only `argv`). When `argv0` is present it decides, as upstream does. The original patch also rejected rows whose `argv[0]` differed from `argv0`; that broke upstream's wrapper case, so the fork follows upstream there.
- Herdr pane allocation accepts the agent directory (`~/.pi/agent`) and its `pi-subagents` directory when they are owned by you and not writable by group or others, so a default 0755 install works. Upstream requires both to be 0700. The lock directory itself is still 0700, and no directory's mode is changed.
- With `enableSlashCommands: false`, `/workbench` and `/workbench-finish` are not registered either. The `workbench_finish` tool still is.

## Install

Install it from GitHub, then install the native host's pinned SDK in the checkout Pi made. Remove upstream `pi-subagents` first, since both register the same tools.

```bash
pi remove npm:pi-subagents        # only if upstream pi-subagents is installed
pi install git:github.com/zzhan111/pi-subagents-workbench
# The workbench's native host needs its pinned Pi SDK:
cd ~/.pi/agent/git/github.com/zzhan111/pi-subagents-workbench
npm ci --ignore-scripts --prefix native-host
```

Run that last `npm ci` again after every `pi update` of this package: Pi clears the checkout when it updates.

Then `/reload` (or restart Pi) and run `/workbench` inside a Herdr terminal. If you set `PI_CODING_AGENT_DIR`, Pi's checkout is under that directory instead of `~/.pi/agent`.

The workbench needs Pi 1.12.0 and a Herdr terminal. It is not on npm: the npm package layout (`npm run build:pkg`) does not include `native-host/` yet.

The package keeps the name `pi-subagents` in `package.json`, so extensions that import `pi-subagents/...` entry points keep working when this fork replaces upstream. Publishing it to npm would need a different name.

## Tests

What runs in CI and locally without a model, a login or a terminal:

- `npm run typecheck` and `npm run lint`
- upstream's unit tests (`npm run test:unit`)
- the workbench tests: `npm run test:workbench`

Not covered by automated tests here: a real Pi session inside Herdr, the real Claude Code, Codex, Cursor and DeepSeek CLIs, and their logins. The `*-live.mjs` scripts and `test/actual-interactive-host.mjs` exercise those by hand; some of them make paid model calls.

## License

MIT. The original copyright notice for pi-subagents (Nico Bailon) is kept in [LICENSE](LICENSE), with a line added for the workbench changes.
