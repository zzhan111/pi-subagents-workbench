import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, readlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ChildSession } from "../src/runs/shared/child-session.ts";
import type { LocalChildBackend, LocalChildBackendInput } from "../src/runs/shared/local-child-backend.ts";
import { createLocalChildBridgeOwner } from "../src/runs/shared/local-child-bridge.ts";
import { canonicalChildOwner } from "../src/runs/shared/child-launch.ts";
import type { CanonicalChildDescriptor, OwnerRecord } from "../src/runs/shared/canonical-child-launch.ts";
import { listBackgroundWorkProviders } from "../src/api/background-work.ts";
import { captureProviderContract, dataOnly, nativeModel, verifyProviderContract, type ProviderContract } from "./provider-contract.ts";
import { nativeHarnessRoute } from "./model-routes.ts";
import * as sdk from "@earendil-works/pi-coding-agent";
import type { NativeLaunchData } from "./production-session.ts";
import { nativeInstanceState } from "../src/runs/shared/native-workbench.ts";

const entry = fileURLToPath(new URL("./entry.mjs", import.meta.url));
import { quote, herdr, alive, pause, owned, awaitIdleShell, closeOwned, allocateOwned, logNativePane as log, type Pane } from "./pane-owner.ts";
interface Owned { invocation: LocalChildBackendInput["invocation"]; contract: { tools?: string[]; requiredTools?: string[]; hookRevision: string; promptDigest: string; supervisorChannelDir?: string; orchestratorSessionId?: string }; pane: Pane; shellPid: number; descriptorPath: string; pid?: number; sessionId?: string; terminal?: string; state: "allocated" | "ready" | "settled" | "closed" }
export default function nativeBackend(): LocalChildBackend {
	const prepared = new WeakMap<LocalChildBackendInput, NativeLaunchData>();
	const live = new Set<ChildSession>();
	return {
		version: 1,
		async preflight(input) {
			nativeInstanceState(input.invocation.instanceId, "preparing");
			try {
				if (!process.env.HERDR_PANE_ID) throw new Error("Native child backend requires an explicit orchestrator pane.");
				const canonical = canonicalChildOwner(input.launch);
				const descriptor = dataOnly(canonical.descriptor()) as CanonicalChildDescriptor;
				if (listBackgroundWorkProviders().length) throw new Error("Owner background-work registrations require a session-filtered bridge before native launch.");
				if (input.launch.runtime.runtimeState || input.launch.runtime.hasPendingSupervisorRequest || input.launch.runtime.holdFinalDrain) throw new Error("Owner-only mutable runtime is not reconstructible.");
				dataOnly(descriptor);
				const source = input.launch.parentProviderRegistry ?? (descriptor.runner ? new sdk.ModelRegistry(await sdk.ModelRuntime.create()) : undefined);
				const providers = await captureProviderContract(source, input.launch.model ?? "");
				const route = nativeHarnessRoute(providers.modelRef);
				if (route.launch === "external-cli") throw new Error(`External harness '${route.harness}' cannot be hosted by a Pi SDK child. Workflow and background children dispatch it natively; a direct foreground child is refused before pane allocation. No provider/model substitution is performed.`);
				const main = herdr("pane", "get", process.env.HERDR_PANE_ID).pane as Pane;
				if (!main?.terminal_id || main.tab_id !== process.env.HERDR_TAB_ID || main.workspace_id !== process.env.HERDR_WORKSPACE_ID) throw new Error("Orchestrator native identity mismatch.");
				prepared.set(input, { descriptor, providers });
			} catch (error) {
				nativeInstanceState(input.invocation.instanceId, "rejected");
				throw error;
			}
		},
		async create(input) {
			const data = prepared.get(input);
			if (!data) throw new Error("Native launch was not preflighted.");
			prepared.delete(input);
			let record: Owned | undefined;
			let dispatchAttempted = false;
			let session: ChildSession | undefined;
			const canonical = canonicalChildOwner(input.launch);
			let completionServices: Promise<void> | undefined;
			const owner = await createLocalChildBridgeOwner(input.invocation, {
				modelId: data.providers.modelRef, data,
				receiveCapture: (value) => {
					const capture = value as { kind: string; sessionId?: string; providers?: ProviderContract };
					if (capture.kind === "completion-services") {
						if (!data.descriptor.runner || completionServices || !capture.providers || capture.providers.modelRef !== data.providers.modelRef || !capture.sessionId || capture.sessionId !== record?.sessionId) throw new Error("Invalid retained completion services.");
						completionServices = verifyProviderContract(capture.providers, false).then((modelRegistry) => {
							canonical.retainCompletionIntentContext({ model: nativeModel(modelRegistry, capture.providers!.modelRef), modelRegistry, sessionId: capture.sessionId });
						});
						void completionServices.catch(() => {});
					} else canonical.receive(value as OwnerRecord);
					if (process.env.PI_NATIVE_CHILD_EVIDENCE) {
						const stripSecrets = (entry: unknown): unknown => {
							if (!entry || typeof entry !== "object") return entry;
							if (Array.isArray(entry)) return entry.map(stripSecrets);
							const out: Record<string, unknown> = {};
							for (const [key, field] of Object.entries(entry as Record<string, unknown>)) {
								if (key === "environment" || key === "auth") continue;
								out[key] = stripSecrets(field);
							}
							return out;
						};
						appendFileSync(`${process.env.PI_NATIVE_CHILD_EVIDENCE}.captures`, JSON.stringify({ instanceId: input.invocation.instanceId, record: stripSecrets(value) }) + "\n", { mode: 0o600 });
					}
				},
				onReady({ pid, sessionId }) {
					if (!record) throw new Error("Native child acknowledged before pane allocation.");
					owned(record);
					const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
					const terminal = readlinkSync(`/proc/${pid}/fd/0`);
					const info = herdr("pane", "process-info", "--pane", record.pane.pane_id).process_info;
					if (!argv.includes(entry) || !argv.includes(owner.descriptorPath) || readlinkSync(`/proc/${pid}/fd/1`) !== terminal || !terminal.startsWith("/dev/pts/") || !info.foreground_processes.some((item: { pid: number }) => item.pid === pid) || info.shell_pid !== record.shellPid) throw new Error("Native host PID/argv/TTY/pane identity mismatch.");
					Object.assign(record, { pid, sessionId, terminal, state: "ready" });
					log(record);
				},
				onShutdownRequested() {
					void (async () => {
						session ??= await owner.session;
						session.shutDown = true;
						await session.abort();
						await session.dispose();
					})().catch((error) => console.error("Owner-requested native shutdown failed:", error));
				},
				async proveHostExit(pid) {
					if (!record || record.pid !== pid) throw new Error("Native shutdown PID identity mismatch.");
					const deadline = Date.now() + 10000;
					while (alive(pid)) { if (Date.now() >= deadline) throw new Error("Native host did not exit after acknowledged shutdown."); await pause(); }
					await closeOwned(record);
				},
			});
			try {
				const allocation = await allocateOwned(input.invocation, input.launch.cwd);
				const pane = allocation.pane;
				record = { ...allocation, invocation: input.invocation, contract: { tools: data.descriptor.session.tools, requiredTools: data.descriptor.runtime.requiredTools, hookRevision: data.descriptor.revision, promptDigest: createHash("sha256").update(data.descriptor.session.systemPrompt ?? data.descriptor.session.appendSystemPrompt ?? "").digest("hex"), supervisorChannelDir: data.descriptor.runtime.supervisorChannelDir, orchestratorSessionId: data.descriptor.runtime.orchestratorSessionId }, descriptorPath: owner.descriptorPath };
				owner.assertCanLaunch();
				log(record);
				owned(record);
				await awaitIdleShell(record);
				const command = [process.env.PI_NATIVE_NODE_BIN ?? execFileSync("which", ["node"], { encoding: "utf8" }).trim(), "--experimental-strip-types", entry, owner.descriptorPath].map(quote).join(" ");
				owner.assertCanLaunch();
				dispatchAttempted = true;
				herdr("pane", "run", pane.pane_id, command);
				session = await owner.session;
				const child = session;
				const settle = child.settle!.bind(child);
				child.settle = async () => { await settle(); record!.state = "settled"; log(record!); };
				const dispose = child.dispose.bind(child);
				let disposal: Promise<void> | undefined;
				child.dispose = () => disposal ??= dispose().then(async () => {
					if (data.descriptor.runner && !completionServices) throw new Error("Native runner omitted retained completion services.");
					await completionServices;
					live.delete(child);
				});
				live.add(child);
				return child;
			} catch (error) {
				const cleanupErrors: unknown[] = [];
				try { await owner.close(); } catch (cleanupError) { cleanupErrors.push(cleanupError); }
				if (record) try {
					if (dispatchAttempted) {
						if (!record.pid) {
							owned(record);
							const info = herdr("pane", "process-info", "--pane", record.pane.pane_id).process_info;
							const candidates = info.foreground_processes.filter((item: { argv?: string[] }) => item.argv?.includes(entry) && item.argv.includes(owner.descriptorPath));
							if (info.shell_pid !== record.shellPid || candidates.length !== 1 || !Number.isSafeInteger(candidates[0].pid) || candidates[0].pid <= 0) throw new Error("Native host execution is uncertain. Retaining pane and ownership evidence.");
							record.pid = candidates[0].pid;
						}
						const pid = record.pid;
						if (!pid) throw new Error("Native host execution is uncertain. Retaining pane and ownership evidence.");
						if (alive(pid)) {
							owned(record);
							const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
							const terminal = readlinkSync(`/proc/${pid}/fd/0`);
							const info = herdr("pane", "process-info", "--pane", record.pane.pane_id).process_info;
							if (!argv.includes(entry) || !argv.includes(owner.descriptorPath) || !terminal.startsWith("/dev/pts/") || (record.terminal && terminal !== record.terminal) || readlinkSync(`/proc/${pid}/fd/1`) !== terminal || info.shell_pid !== record.shellPid || !info.foreground_processes.some((item: { pid: number }) => item.pid === pid)) throw new Error("Native host identity is unproved. Retaining pane and ownership evidence.");
							process.kill(pid, "SIGTERM");
							const deadline = Date.now() + 15000;
							while (alive(pid) && Date.now() < deadline) await pause();
						} else if (!record.sessionId || !record.terminal) throw new Error("Native host exit is unproved. Retaining pane and ownership evidence.");
					}
					await closeOwned(record);
				} catch (cleanupError) { cleanupErrors.push(cleanupError); }
				if (cleanupErrors.length) throw new AggregateError([error, ...cleanupErrors], `Native child ${input.invocation.instanceId} startup failed: ${error instanceof Error ? error.message : String(error)}; cleanup failed.`, { cause: error });
				throw error;
			}
		},
		async dispose() {
			if (live.size) throw new Error("Native backend still owns live sessions.");
		},
	};
}
