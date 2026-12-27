import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const NATIVE_WORKBENCH_DIR = "PI_NATIVE_WORKBENCH_DIR";
export const WORKBENCH_CHOICES = ["Keep WORKBENCH MODE", "Disable WORKBENCH MODE"] as const;
type RootState = { version: 1; sessionId: string; task: number; mode: "enabled" | "disabled"; phase: "idle" | "active" | "finishing" | "finished" };
export type NativeBlockerReason = "live" | "unknown" | "foreign" | "invalid";
export interface NativeBlocker {
	instanceId: string;
	registryPath: string;
	reason: NativeBlockerReason;
	diagnosis: string;
}
export type NativeInspection =
	| { kind: "clear" }
	| { kind: "settling"; pending: number }
	| { kind: "blocked"; blockers: NativeBlocker[] };
class BlockedError extends Error { override name = "BlockedError"; }
export type NativeInstanceState = "preparing" | "allocated" | "ready" | "settled" | "closed" | "rejected";
function write(file: string, value: unknown) {
	const temporary = `${file}.${randomUUID()}.tmp`;
	writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
	renameSync(temporary, file);
}
export function nativeInstanceState(instanceId: string, state: NativeInstanceState, identity?: unknown) {
	const directory = process.env[NATIVE_WORKBENCH_DIR];
	if (!directory) return;
	if (!/^[a-zA-Z0-9_-]{8,96}$/u.test(instanceId)) throw new Error("Invalid native registry instance identity.");
	const root = JSON.parse(readFileSync(join(directory, "root.json"), "utf8")) as RootState;
	if (root.mode !== "enabled" && state === "preparing") throw new Error("WORKBENCH MODE is disabled.");
	write(join(directory, "instances", `${instanceId}.json`), { instanceId, state, identity });
}
export function createNativeWorkbench(sessionId: string, directory = mkdtempSync(join(tmpdir(), "pi-native-workbench-"))) {
	mkdirSync(join(directory, "instances"), { recursive: true, mode: 0o700 });
	const rootFile = join(directory, "root.json");
	let state: RootState = existsSync(rootFile) ? JSON.parse(readFileSync(rootFile, "utf8")) : { version: 1, sessionId, task: 0, mode: "enabled", phase: "idle" };
	if (state.version !== 1 || state.sessionId !== sessionId || !Number.isSafeInteger(state.task) || state.task < 0 || !["enabled", "disabled"].includes(state.mode) || !["idle", "active", "finishing", "finished"].includes(state.phase)) throw new Error("Native workbench root registry identity or state mismatch.");
	const save = () => write(rootFile, state);
	save();
	let admissions = 0;
	let finishing: Promise<void> | undefined;
	let finishController: AbortController;
	let finishListeners: (() => void)[] = [];
	const joinSignal = (signal?: AbortSignal) => {
		if (!signal) return;
		const cancel = () => finishController.abort(new Error("Root finish cancelled.", { cause: signal.reason }));
		if (signal.aborted) cancel();
		else {
			signal.addEventListener("abort", cancel, { once: true });
			finishListeners.push(() => signal.removeEventListener("abort", cancel));
		}
	};
	return {
		directory,
		state: () => ({ ...state }),
		admit() {
			if (state.mode !== "enabled" || state.phase === "finishing") throw new Error("WORKBENCH MODE is disabled or the root task is finishing.");
			if (state.phase !== "active") { state = { ...state, phase: "active", task: state.task + 1 }; finishing = undefined; save(); }
			admissions++;
			let released = false;
			return () => { if (!released) { released = true; admissions--; } };
		},
		instances() {
			return readdirSync(join(directory, "instances")).filter((name) => name.endsWith(".json")).map((name) => JSON.parse(readFileSync(join(directory, "instances", name), "utf8")) as { instanceId: string; state: NativeInstanceState });
		},
		finish(options: {
			busy(): boolean;
			choose(title: string, choices: string[]): Promise<string | undefined>;
			inspect(signal: AbortSignal): NativeInspection;
			signal?: AbortSignal;
			report?(status: { admissions: number; pending: number | undefined; blockers: NativeBlocker[] }): void;
			wait?: () => Promise<void>;
			timeoutMs?: number;
		}) {
			if (finishing) { if (state.phase === "finishing") joinSignal(options.signal); return finishing; }
			if (state.phase === "finished") return Promise.resolve();
			const before = { ...state };
			finishController = new AbortController();
			joinSignal(options.signal);
			const { signal } = finishController;
			const deadline = Date.now() + (options.timeoutMs ?? 30 * 60 * 1000);
			const timeoutError = () => new Error("Root finish timed out before child, scheduler, supervisor, native cleanup, and choice settled.");
			const timer = setTimeout(() => finishController.abort(timeoutError()), Math.max(0, deadline - Date.now()));
			const check = () => { signal.throwIfAborted(); if (Date.now() >= deadline) throw timeoutError(); };
			const cancellable = async <T>(run: () => Promise<T>) => {
				check();
				let cancel!: () => void;
				const aborted = new Promise<never>((_resolve, reject) => {
					cancel = () => reject(signal.reason);
					signal.addEventListener("abort", cancel, { once: true });
				});
				try { return await Promise.race([run(), aborted]); }
				finally { signal.removeEventListener("abort", cancel); }
			};
			const drained = () => {
				check();
				if (admissions || options.busy()) {
					options.report?.({ admissions, pending: undefined, blockers: [] });
					return false;
				}
				const inspection = options.inspect(signal);
				check();
				options.report?.({ admissions, pending: inspection.kind === "settling" ? inspection.pending : 0, blockers: inspection.kind === "blocked" ? inspection.blockers : [] });
				if (inspection.kind === "blocked") throw new BlockedError(`Root task ${state.task} finish blocked.\n${inspection.blockers.map(item => `${item.instanceId} (${item.reason}) ${item.registryPath}: ${item.diagnosis}`).join("\n")}\nInspect the exact ownership and registry paths, let the owner settle, then retry /workbench-finish. No records were retired.`);
				return !admissions && !options.busy() && inspection.kind === "clear";
			};
			state = { ...state, task: state.phase === "idle" ? state.task + 1 : state.task, phase: "finishing" };
			finishing = (async () => {
				save();
				while (!drained()) {
					if (options.wait) await cancellable(options.wait);
					else await cancellable(() => new Promise<void>(resolve => setTimeout(resolve, 50)));
				}
				const choice = await cancellable(() => options.choose("WORKBENCH MODE", [...WORKBENCH_CHOICES]));
				check();
				if (!WORKBENCH_CHOICES.includes(choice as typeof WORKBENCH_CHOICES[number])) throw new Error("Root finish cancelled. An explicit WORKBENCH MODE choice is required.");
				if (!drained()) throw new Error("Root finish barriers changed during the choice. Inspect owned work and retry /workbench-finish.");
				check();
				state = { ...state, phase: "finished", mode: choice === WORKBENCH_CHOICES[1] ? "disabled" : "enabled" }; save();
			})().catch((error) => {
				finishing = undefined;
				if (state.phase === "finishing") { state = before.phase === "finishing" ? { ...before, phase: "active" } : before; save(); }
				throw error;
			}).finally(() => {
				clearTimeout(timer);
				for (const remove of finishListeners) remove();
				finishListeners = [];
			});
			return finishing;
		},
	};
}
