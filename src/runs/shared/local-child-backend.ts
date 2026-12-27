import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { ChildSession, ChildSessionFactory, ChildSessionLaunch } from "./child-session.ts";

export const LOCAL_CHILD_BACKEND_VERSION = 1;
export const LOCAL_CHILD_BACKEND_MODULE_ENV = "PI_SUBAGENT_LOCAL_BACKEND_MODULE";

export interface LocalChildInvocation {
	readonly instanceId: string;
	readonly parentSessionId: string;
	readonly runId: string;
	readonly childIndex: number;
	readonly agent: string;
}

export interface LocalChildBackendInput {
	readonly invocation: LocalChildInvocation;
	/** The complete owner-resolved launch, including process-local hooks and callbacks. */
	readonly launch: ChildSessionLaunch;
}

export interface LocalChildBackend {
	readonly version: 1;
	/** Reject unsupported contracts without allocating panes, starting processes, or prompting a model. */
	preflight(input: LocalChildBackendInput): Promise<void>;
	/** Create the authoritative child, not a second executor or a passive display. */
	create(input: LocalChildBackendInput): Promise<ChildSession>;
	/** Release backend resources after every attached child has completed shutdown. */
	dispose(): Promise<void>;
}

export type LocalChildBackendModule = () => LocalChildBackend | Promise<LocalChildBackend>;

function invocation(launch: ChildSessionLaunch): LocalChildInvocation {
	const { parentSessionId, runId, childIndex, agent } = launch.runtime;
	if (!parentSessionId || !runId || !agent || typeof childIndex !== "number" || !Number.isSafeInteger(childIndex) || childIndex < 0) {
		throw new Error("Local child backend requires native parentSessionId, runId, childIndex, and agent identity.");
	}
	return Object.freeze({ instanceId: randomUUID(), parentSessionId, runId, childIndex, agent });
}

async function loadBackend(modulePath: string): Promise<LocalChildBackend> {
	if (!path.isAbsolute(modulePath)) throw new Error(`${LOCAL_CHILD_BACKEND_MODULE_ENV} must be an absolute trusted module path.`);
	const loaded = await import(pathToFileURL(modulePath).href) as { default?: unknown };
	if (typeof loaded.default !== "function") throw new Error("Local child backend module must default-export a backend factory.");
	const backend: unknown = await loaded.default();
	if (!backend || typeof backend !== "object" || (backend as LocalChildBackend).version !== LOCAL_CHILD_BACKEND_VERSION ||
		typeof (backend as LocalChildBackend).preflight !== "function" || typeof (backend as LocalChildBackend).create !== "function" ||
		typeof (backend as LocalChildBackend).dispose !== "function") {
		throw new Error("Local child backend must implement version 1, preflight, create, and dispose.");
	}
	return backend as LocalChildBackend;
}

/** Production selection shared by foreground and detached native Pi hosts. No fallback after opt-in. */
export function createLocalBackendChildSessionFactory(fallback: ChildSessionFactory, modulePath = process.env[LOCAL_CHILD_BACKEND_MODULE_ENV]): ChildSessionFactory {
	if (modulePath === undefined) return fallback;
	let backend: Promise<LocalChildBackend> | undefined;
	let closing = false;
	const pending = new Set<Promise<ChildSession>>();
	const live = new Map<string, ChildSession>();
	const parents = new Map<ChildSession, string | undefined>();
	let disposal: Promise<void> | undefined;
	let backendDisposal: Promise<void> | undefined;
	const releaseBackend = () => {
		if (closing && pending.size === 0 && live.size === 0 && backend) {
			backendDisposal ??= backend.then((selected) => selected.dispose());
			return backendDisposal;
		}
	};
	return {
		create(launch) {
			if (closing) return Promise.reject(new Error("Local child backend factory is shutting down."));
			const creating = (async () => {
				if (launch.machine) throw new Error("A configured local child backend does not support machine placement.");
				const input = { invocation: invocation(launch), launch };
				backend ??= loadBackend(modulePath);
				const selected = await backend;
				await selected.preflight(input);
				const session = await selected.create(input);
				let shutdown: Promise<void> | undefined;
				const child: ChildSession = {
					subscribe: (listener) => session.subscribe(listener),
					prompt: (text) => session.prompt(text),
					steer: (text) => session.steer(text),
					followUp: (text) => session.followUp(text),
					abort: () => session.abort(),
					hasQueuedMessages: () => session.hasQueuedMessages?.() === true,
					...(session.settle ? { settle: () => session.settle!() } : {}),
					dispose() {
						shutdown ??= Promise.resolve().then(() => session.dispose()).then(async () => {
							live.delete(input.invocation.instanceId);
							parents.delete(child);
							await releaseBackend();
						});
						return shutdown;
					},
					get messages() { return session.messages; },
					get sessionFile() { return session.sessionFile; },
					get sessionId() { return session.sessionId; },
					get modelId() { return session.modelId; },
					get machineEvidence() { return session.machineEvidence; },
					get placementSnapshot() { return session.placementSnapshot; },
					get detached() { return session.detached; },
					set detached(value) { session.detached = value; },
					get shutDown() { return session.shutDown; },
					set shutDown(value) { session.shutDown = value; },
				};
				live.set(input.invocation.instanceId, child);
				parents.set(child, launch.parentSessionFile);
				return child;
			})();
			pending.add(creating);
			void creating.then(() => pending.delete(creating), () => pending.delete(creating));
			return creating;
		},
		dispose() {
			if (disposal) return disposal;
			closing = true;
			disposal = (async () => {
				await Promise.allSettled([...pending]);
				const children = [...live.values()].filter((child) => !child.detached);
				for (const child of children) child.shutDown = true;
				await Promise.allSettled(children.map((child) => child.abort()));
				const settled = await Promise.allSettled(children.map((child) => child.dispose()));
				const errors = settled.filter((result): result is PromiseRejectedResult => result.status === "rejected").map((result) => result.reason);
				if (errors.length) throw new AggregateError(errors, "Local child backend shutdown failed; owned children are retained.");
				await releaseBackend();
			})();
			return disposal;
		},
		// One parent session shutting down (pi-web) stops only its own attached children; the backend stays up for the others.
		async disposeForParent(parentSessionFile) {
			const children = [...live.values()].filter((child) => !child.detached && parents.get(child) === parentSessionFile);
			for (const child of children) child.shutDown = true;
			await Promise.allSettled(children.map((child) => child.abort()));
			const settled = await Promise.allSettled(children.map((child) => child.dispose()));
			const errors = settled.filter((result): result is PromiseRejectedResult => result.status === "rejected").map((result) => result.reason);
			if (errors.length) throw new AggregateError(errors, "Local child backend shutdown failed; owned children are retained.");
		},
	};
}
