# Production native child host

`backend.ts` implements an opt-in `LocalChildBackend` for foreground canonical launches. Nothing enables it globally.

Exact `openai/gpt-5.5` and `openai/gpt-6.1-sol` references use original Pi SDK roles and their foreground/detached paths. `deepseek/*`, `openai-codex/*`, and `cursor/*` workbench children route to their external CLI harnesses (`deepseek-dsh`, Codex exec, Cursor agent) with a run-bound MCP supervisor. SDK launches for those external harnesses reject before allocation instead of silently translating role tools. Both paths use exact pane cleanup and explicit root Keep/Disable selection. Private run artifacts are not distributed.

## Launch contract

`buildInProcessChildLaunch` and `createReportedChildSessionInput` privately register canonical launch ownership. The backend transfers resolved fields and a generated-hook revision. It does not recognize hook names, serialize functions, rediscover roles, or use `serializeHerdrPiLaunch`.

`production-session.ts` recreates `createCapturedChildHooks` and passes the original tools, prompts, storage, extension settings, and runtime policy to the default SDK factory. One `AgentSession` executes in the native terminal. `InteractiveMode` and owner commands address that session.

Diagnostic clearing, raw extension acknowledgements, structured values, acceptance reports, extension errors, watchdog status, and drain-held changes return to the original owner sinks. Each record has the connection's instance ID and an increasing sequence. The owner applies records before acknowledgement.

## Supported providers

Provider reconstruction supports SDK 1.12.0 only (builds for older Pi versions require the previous package) and the approved model identities. The production SDK backend admits `openai/gpt-5.5` and `openai/gpt-6.1-sol` (`nativeHarnessRoute(...).launch === "pi-model"`). Its selected model, configuration, and resolved authentication must match in owner, native host, and retained completion services. `deepseek/deepseek-flash` routes through the DeepSeek Harness (`dsh`) CLI, and `openai-codex/gpt-6.1-sol` through actual Codex CLI exec — neither is an SDK inference session. Preflight enumerates actual registrations. Executable registrations, native extension providers, runtime credential overrides, and owner-only background-work providers reject before pane allocation.

The host checks the SDK revision, effective model definition, resolved authentication, authentication source, models files, inherited provider configurations, and relevant environment. This check does not require equal function objects across processes. Child-loaded extensions retain precedence over inherited configurations.

Background runners retain effective data-only model services after native shutdown. A completion-provider mismatch fails closed. Owner-only background-work provider registrations remain unsupported.

## Settlement and shutdown

The bridge closes owner input admission at settlement. The source-owned SDK fork closes keyboard admission and tracks accepted submit, follow-up, and interactive prompt operations. Settlement waits for those operations, SDK idle state, queues, local drain and supervisor state, and owner capture acknowledgements. Cached queue getters do not establish completion.

`sdk-interactive-fork.mjs` applies a pinned source patch in memory. It adds input admission and an explicit owner shutdown callback without editing installed files or replacing runtime methods. Keyboard quit, extension shutdown, and ordinary signal shutdown use the owner lifecycle. The default factory emits extension shutdown once.

Logical messages are limited to 16 MiB. The encoded send queue is limited to 32 MiB and waits for socket drain. Physical frames remain limited to 1 MiB. Transcript snapshots still scan the full history.

## Native ownership

After preflight, each path creates one same-tab right split without focus. `pane-owner.ts` shares ownership and closure checks. Records bind the invocation UUID, parent/run/index, pane, terminal, shell PID and host PID. SDK records retain their SDK session; CLI records retain the actual CLI PID and session/thread ID.

`cli-launch.ts` binds private fixed-parent MCP metadata only for this source backend's explicit workbench opt-in. `cli-runner-entry.mjs` starts an authoritative terminal host that executes the real binary. Claude Code and Codex run in their own full interface through `cli-interactive.ts`; Cursor and DeepSeek, and any launch the full interface cannot take, run through the existing adapter and parser (`claude -p`, Codex exec, Cursor agent print, `dsh`) with `pane-transcript.ts` drawing the pane. Neither is a passive second-pane mirror. The host checks the inherited CLI credential/proxy environment digest without serializing credential values; a mismatch fails closed. It waits for a verified owner start grant, tracks owner loss and cancellation, and returns the real JSONL/final-message result before exact cleanup.

`cli-interactive.ts` maps the bound print/exec argv to the full interface and rejects what it cannot map, so the receipt's limits hold on both routes. `InteractiveUnavailable` is thrown only while no turn has begun; that is what makes the transcript fallback safe. Completion comes from Claude Code hooks (`cli-event-hook.mjs`, which also denies `PermissionRequest`) or from the root rollout file in a run-owned `CODEX_HOME`. The supervisor server writes `supervisor-ready.json` when a client lists its tools; an interactive run without that file is not reported as done. The program shares the host's foreground process group, so its descendants are tracked by parentage and start time and are all ended before the pane closes.

`codex-supervisor-mcp.mjs` reuses the original child-side supervisor tool. The normal Pi parent's existing supervisor channel discovers and replies to requests. Only a bound local code-owned Codex, Cursor, DeepSeek, or routed Claude launch that injects the run-owned supervisor MCP reports native-mcp supervisor support. Direct claude-code profiles keep empty strict MCP and stay unsupported until argv proves the supervisor wiring. Explicit supervisor capability narrowing rejects before owner metadata or pane allocation. The run marks its MCP server required, so missing initialization fails CLI startup instead of silently dropping the tool. Generic/remote adapters, resume, steer, arbitrary Pi extensions, nested delegation and Pi permission/tool-budget translation are not promoted. Required unsupported role capabilities must reject; do not replace an explicitly requested original SDK role with a CLI profile silently.

Cursor uses a private call-scoped `--plugin-dir` and CLI configuration, not global MCP edits or an isolated HOME. Its namespace is `plugin-pi-supervisor-pi-supervisor`; the scoped permission allows only `contact_supervisor`. Read-only execution uses agent print mode with sandbox enabled and write/shell denies because Ask rejects this non-read-only coordination tool. Machine denies and read-only project permission overrides fail admission. HOME, credentials and compile/plugin caches stay CLI-owned; the configured model is not overridden. The receipt distinguishes this policy from generic Ask. Runtime supervisor rejection fails the child instead of trying alternate routes. The stdio bootstrap proves transport initialization, not model tool discovery; the paid runtime check establishes discovery. Admission errors return a failed result without pane allocation. The source `CURSOR_CONFIG_DIR` is not part of the inherited machine environment digest because the host validates a generated run-private configuration; HOME, credential and cache checks remain enforced.

Scheduled workflow owners consume full and child-targeted stop requests through the existing workflow control inbox. A stopped/rejected child retires any orphaned blocking supervisor request, so root finish does not wait for that request's expiry. Uncertain owner-loss settlement still retains its pane until explicit exact recovery.

Readiness checks `/proc` argv and terminal descriptors against Herdr's exact foreground process. Cleanup waits for acknowledged shutdown and OS process death, then waits for the recorded shell to regain the foreground. Only the recorded pane and terminal can close. Identity drift fails closed.

## Verification commands

Install the pinned host SDK first: `npm ci --ignore-scripts --prefix native-host`.

```sh
node --experimental-strip-types test/canonical-native-launch.mjs
node test/codex-supervisor-mcp.test.mjs
node test/native-codex-contract.test.mjs
node test/native-cursor-contract.test.mjs
npm run test:local-bridge
npm run test:local-backend
npm run test:workbench-activation
npm run test:workbench-reload
npm run test:actual-host
node --experimental-strip-types test/actual-interactive-host.mjs --settlement
```

Paid checks require separate authorization. Use a shell with the intended source agent directory, not the empty agent directory used for zero-model checks.

```sh
PI_NATIVE_CODEX=1 node test/native-codex-supervisor-live.mjs
PI_NATIVE_CURSOR=1 node test/native-cursor-supervisor-live.mjs
PI_NATIVE_OPENAI=1 node test/native-openai-live.mjs
```

The Codex and Cursor checks each run a real Pi parent model, replies through its normal subagent_supervisor tool, verifies actual CLI/MCP execution in an owned pane and receives the real async result. Its root is RPC-controlled; do not call that a visible parent TUI demo. The OpenAI check runs two SDK rounds on exact `openai/gpt-6.1-sol` and checks actual child assistant messages for provider `openai`, not `openai-codex`. The drivers use private Pi agent directories and preserve evidence without changing global configuration. CLI authentication remains CLI-owned.

`PI_NATIVE_DEEPSEEK=1 node test/native-deepseek-live.mjs` is a retained historical driver for the pre-routing contract (two original reviewer SDK rounds). It asserts the opposite of current `deepseek/*` → `deepseek-dsh` routing and is not a current acceptance command. Update it to a plain agent plus an explicit model with `async:true` before re-authorizing paid DeepSeek verification. The older SDK Codex sentinel and dynamic matrix are likewise historical; they are not the current routing acceptance commands.

`PI_NATIVE_CURSOR_MATRIX=1 node test/native-cursor-matrix-live.mjs CASE` runs one separately authorized paid case. Its 15-case table covers scoped writer execution, startup/running/blocking cancellation, two-instance overlap, timeout, CLI crash, actual scheduled launch, paused/resumed schedules, overlap suppression, scheduled targeted stop/deadline, queued cancellation, worker loss and root finish/Keep/Disable. The final cohort passed all 15 on identical production hashes. The parent is command-driven through the public bridge, not a new parent-model reasoning proof. Earlier normal-parent proofs precede the final matrix fixes. Owner-loss passed only with documented exact test-owned recovery after fail-closed retention. Four concurrent startups previously failed the old five-second CLI preflight ceiling; the operator-approved local ceiling is now 15 seconds and must stay covered by regression checks. One writer replay invented an absolute path, was rejected and failed; the final relative-path fixture passed without broader permission. Strict marker-only output, persistent schedule restart/catch-up and arbitrary permissions/plugins are not guaranteed.
