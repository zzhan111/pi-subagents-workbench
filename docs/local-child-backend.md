# Local child backend contract

This source fork adds a production backend selection point for native local Pi children. The opt-in interactive Herdr implementation is documented in [the native host guide](../native-host/README.md). Selection alone does not enable it globally.

## Selection

`PI_SUBAGENT_LOCAL_BACKEND_MODULE` selects an absolute trusted module path for one host process. The foreground host snapshots the setting when its child factory is first created. Detached runners inherit the environment and select through their ordinary production factory. Changing the environment of an existing factory does not replace its backend. `/workbench` rotates the process-wide factory after successful in-place attachment. Admitted work keeps its old factory reference; later invocations snapshot the new backend. Parent shutdown/reload disposes both current and retired generations and retains failed ownership.

An absent variable preserves the ordinary factory. An empty, relative, missing, malformed, or incompatible module fails when the first child is requested. Selection never falls back after opt-in. Enabling the setting without requesting a child imports nothing and allocates no resources.

## Session `/workbench` activation

The patched package remains a single subagents runtime. Installation loads ordinary execution with the backend off. `/workbench` requires current host SDK 1.4.0 (builds for Pi 1.3 require the previous package) and validates the package root, bundled SDK interactive digest, native backend entry, and current Herdr orchestrator identities. Activation may run while the parent streams, a tool executes, or child/coordinator/scheduler/supervisor work is active. Herdr identity probing is asynchronous. Attachment registers the finish surfaces and rotates the factory in place, without disposing old children or reloading the parent. Failed attachment restores the prior environment and allows a retry. Session replacement restores the prior backend and registry-directory settings. It does not invent `resources_discover.extensionPaths`, replace packages at runtime, or resume paused agents. In-place attachment creates the session-local workbench registry and registers `/workbench-finish`; an explicit later reload restores the opt-in.

`pi-subagents/local-child-backend` exports version 1, the environment key, and the contract types. The module default export is a factory returning `LocalChildBackend`, synchronously or asynchronously. The owner validates its version and methods before admission.

```typescript
import type { LocalChildBackend } from "pi-subagents/local-child-backend";

export default function (): LocalChildBackend {
  return {
    version: 1,
    async preflight({ launch }) {
      throw new Error(`Interactive transport is not implemented for ${launch.model}`);
    },
    async create() {
      throw new Error("No admitted contracts");
    },
    async dispose() {},
  };
}
```

This example rejects every request. It is not a pane backend.

## Invocation identity

Every native `create()` request receives a frozen invocation record containing `instanceId`, `parentSessionId`, `runId`, `childIndex`, and `agent`. A new UUID distinguishes execution instances even if a later attempt reuses the native tuple. Two same-name agents never share an instance key. The owner rejects missing or invalid native identity before loading the backend.

The backend receives the complete owner-resolved `ChildSessionLaunch` by reference. The owner does not reconstruct policy, strip tools, select another model, serialize callbacks, or submit a second task. The launch includes provider registry references, inline hooks, required extensions, storage, system policy, environment, and runtime callbacks when the existing executor supplies them.

## Backend obligations

`preflight()` rejects unsupported contracts before allocating panes, starting processes, or executing a model. Configuration import and the backend factory must also avoid those effects. Preflight must establish actual provider compatibility; a model catalog entry does not establish provider entitlement.

`create()` returns the single authoritative `ChildSession`. It must not submit a task. The existing executor subscribes and submits the prompt through that returned session. A backend cannot substitute a passive display or independently execute the same task through another CLI.

An out-of-process implementation must preserve the meaning of every hook, provider reference, callback, tool, extension, supervisor barrier, result, and control method, or reject that launch in preflight. Type compatibility alone does not prove this. Version 1 does not supply a serialization or provider-transfer mechanism.

A rejected or failed `create()` must clean any resources it allocated. No session handle exists for the owner to dispose when creation throws.

## Ownership and shutdown

The owner tracks live children by instance UUID. Session subscriptions, controls, messages, model, storage identity, placement evidence, and detached flags delegate to the authoritative session. The owner calls child disposal at most once. A successful child disposal removes its live binding. Disposal failure remains a rejected promise and retains its live binding.

Factory shutdown waits for in-flight creation. It rejects later creation, marks attached children as shut down, aborts them, and awaits their disposal. Cleanup failure propagates rather than fabricating success. Backend disposal runs only after every live binding has been released. Detached children remain live and retain the backend until their own disposal succeeds.

The backend must define successful `ChildSession.dispose()` as authoritative shutdown and owned-resource cleanup proof. This owner contract does not inspect Herdr pane ownership or turn `agent_end`, idle, or a prompt return into proof that a pane can close.

## Scope limits

- Configured local backends reject machine placement before backend creation. With no setting, existing remote placement is unchanged.
- External CLI adapters and external-job runners do not pass through the native Pi factory. This setting does not govern them. A future strict workbench mode must reject unsupported adapters at their admission boundary.
- Workflow controllers do not call this factory and receive no invocation record. Actual native leaves do.
- The opt-in Herdr backend implements the root task-finish action, Keep/Disable selection, root-owned registry, pane allocation, and interactive transport. The generic owner contract does not provide those features by itself.
- The existing factory replacement APIs remain test seams. Production selection does not call them.

## Verification

`npm run test:local-backend` runs mock backend tests for exact identity, concurrent same-name children, next-round freshness, policy forwarding, admission rejection, controls, shutdown races, cleanup failure, and detached retention.

`node test/isolated-local-backend-load.mjs` starts an isolated actual Pi host. It explicitly loads this source fork, copies unchanged poteto-agent and reviewer definitions into a temporary agent directory, and invokes their native structured delegation route. The test backend records admission and intentionally rejects every launch. Assertions require the exact requested `openai-codex/gpt-6.1-sol` model, original declared tools, hooks, system policy, native provider registry, and zero model turns. The host never starts parent model work.

That test proves the production owner selection and rejection path. It does not prove interactive execution, live provider entitlement, background process transport, nested execution, pane cleanup, or the six-goal workbench experience. It creates no Herdr panes and retains logs in its printed temporary artifact directory.

## Local session transport

The `pi-subagents/local-child-backend` entry point also exports `createLocalChildBridgeOwner`, `serveLocalChildSession`, and `LocalChildBridgeOwner`. These functions connect an owner to an already materialized child session. They do not launch Pi, create panes, or transfer a `ChildSessionLaunch`.

`createLocalChildBridgeOwner(invocation, options)` creates a private mode-0700 directory, a mode-0600 Unix socket, and a mode-0600 descriptor. The descriptor contains a random token and the exact invocation identity. The result exposes `descriptorPath`, a `session` promise, and an idempotent `close()` operation. Admission expires after `admissionTimeoutMs`, which defaults to 30 seconds. An unused endpoint allocates no child session.

`serveLocalChildSession(descriptorPath, createSession)` runs in the authoritative host. The host acknowledges its invocation, PID, token, and all five supported operations before the owner admits it. Only then does the host call `createSession(invocation)`. That callback owns the actual launch materialization and retains its process-local providers and closures. No callback is serialized or inferred from an agent name.

The owner requires an exact `modelId` and a `proveHostExit(pid)` callback. The ready acknowledgement carries the native session ID, model ID, messages, session file, and queued-message state. A model or session identity change fails the connection. Prompt completion follows the host's `ChildSession.prompt()` promise, not an `agent_end` event. Correlated steering, follow-up, and abort requests can execute while a prompt is pending.

Disposal aborts active work, waits for in-flight operations, disposes the authoritative session, and acknowledges shutdown. The owner then waits for transport closure and calls `proveHostExit` with the acknowledged PID. Only successful process proof releases the private endpoint. A shutdown acknowledgement alone does not prove process exit. Cleanup failures retain the endpoint until the caller explicitly closes it. `close()` cancels admission and releases transport resources. It does not prove host or pane cleanup.

The transport uses the existing bounded JSON frame codec. It rejects malformed frames, unexpected operations, replayed request IDs, identity changes, and missing capabilities. Logical messages are limited to 16 MiB and the encoded send queue to 32 MiB. Physical frames remain limited to 1 MiB. Queued-message reads use the latest host snapshot. They do not perform a synchronous cross-process query. These limits must be addressed or rejected before using this transport for a production launch contract that requires stronger guarantees.

The opt-in Herdr backend supplies the production host launcher and canonical launch materialization. Selecting an arbitrary backend module does not select this transport automatically. Provider and owner-only runtime limits remain enforced by native preflight.

`npm run test:local-bridge` runs subprocess tests with mock `ChildSession` implementations. The tests exercise real Unix sockets, different host PIDs, concurrent same-name instances, control while prompting, startup and cleanup failures, owner loss during creation, and process-exit proof. They do not run Pi models or create Herdr panes. The isolated package-load test remains an admission-rejection test.
