import { appendFileSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { nativeInstanceState, type NativeBlocker, type NativeInspection } from "../src/runs/shared/native-workbench.ts";
import { withHerdrPaneAllocationLock } from "../src/runs/shared/placement-host.ts";
import { herdr, planGrid, reconcile, recoveryScratch, type Snapshot } from "./pane-grid.ts";

export { herdr } from "./pane-grid.ts";

export const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
/** A shell line whose own echo is wiped before the program draws; the pane then shows only the agent. */
export const paneCommand = (argv: readonly string[]) => `clear; ${argv.map(quote).join(" ")}`;
export function alive(pid: number) {
	try { process.kill(pid, 0); return true; }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
}
export const pause = () => new Promise((resolve) => setTimeout(resolve, 25));
export interface Pane { pane_id: string; terminal_id: string; tab_id: string; workspace_id: string; tokens?: Record<string, string> }
export interface NativePaneRecord { invocation: { instanceId: string; agent?: string }; pane: Pane; shellPid: number; pid?: number; state: "allocated" | "ready" | "settled" | "closed"; label?: string }
const AGENT_STATE = { allocated: "working", ready: "working", settled: "done" } as const;
function agentName(record: NativePaneRecord): string {
	const base = (record.invocation.agent ?? "child").toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^[^a-z]+/u, "").slice(0, 20) || "child";
	return `${base}-${record.invocation.instanceId.slice(0, 6)}`;
}
export function logNativePane(record: NativePaneRecord) {
	nativeInstanceState(record.invocation.instanceId, record.state, record);
	if (record.state !== "closed") {
		// Sidebar metadata is cosmetic, so a pane that vanished mid-cleanup must not fail settlement.
		try {
			herdr("pane", "report-metadata", record.pane.pane_id, "--source", "pi-native-child", "--token", `native-child=${record.invocation.instanceId}`, ...(record.label ? ["--title", record.label] : []));
			herdr("pane", "report-agent", record.pane.pane_id, "--source", "pi-native-child", "--agent", agentName(record), "--state", AGENT_STATE[record.state]);
		} catch { /* best-effort display */ }
	}
	if (process.env.PI_NATIVE_CHILD_EVIDENCE) appendFileSync(process.env.PI_NATIVE_CHILD_EVIDENCE, JSON.stringify(record) + "\n", { mode: 0o600 });
}
// Unlocked checks can land while another child's reflow parks this pane in the scratch tab.
export function owned(record: NativePaneRecord, tabs: readonly string[] = placedTabs(record)): Pane {
	const pane = herdr("pane", "get", record.pane.pane_id).pane as Pane;
	if (!pane || pane.pane_id !== record.pane.pane_id || pane.terminal_id !== record.pane.terminal_id || !tabs.includes(pane.tab_id) || pane.workspace_id !== record.pane.workspace_id || pane.tokens?.["native-child"] !== record.invocation.instanceId) throw new Error("Native child pane/terminal ownership drift. No mutation permitted.");
	return pane;
}
export async function awaitIdleShell(record: NativePaneRecord, tabs?: readonly string[]) {
	const deadline = Date.now() + 5000;
	while (true) {
		owned(record, tabs);
		const info = herdr("pane", "process-info", "--pane", record.pane.pane_id).process_info;
		if (info.shell_pid !== record.shellPid) throw new Error("Native child shell identity changed.");
		if (info.foreground_processes.every((item: { pid: number }) => item.pid === record.shellPid)) return;
		if (Date.now() >= deadline) throw new Error("Native child shell did not become idle. No terminal mutation sent.");
		await pause();
	}
}
function mainPane(): Pane {
	const id = process.env.HERDR_PANE_ID;
	if (!id) throw new Error("Native grid requires an explicit main pane.");
	const main = herdr("pane", "get", id).pane as Pane;
	if (main.pane_id !== id || !main.terminal_id || main.tab_id !== process.env.HERDR_TAB_ID || main.workspace_id !== process.env.HERDR_WORKSPACE_ID) throw new Error("Native grid main identity mismatch.");
	return main;
}
function withGridLock<T>(main: Pane, action: () => Promise<T>): Promise<T> {
	if (!process.env.HERDR_SOCKET_PATH) throw new Error("Native grid requires a socket endpoint.");
	return withHerdrPaneAllocationLock(JSON.stringify(["native-grid", resolve(process.env.HERDR_SOCKET_PATH), main.workspace_id, main.tab_id]), async () => {
		if (mainPane().terminal_id !== main.terminal_id) throw new Error("Native grid main terminal changed while waiting for allocation.");
		return action();
	});
}
function gridChildren(main: Pane): { children: NativePaneRecord[]; foreign: boolean } {
	const directory = process.env.PI_NATIVE_WORKBENCH_DIR;
	if (!directory) throw new Error("Native grid requires a workbench registry.");
	const panes = herdr("pane", "list").panes as Pane[];
	const scratch = recoveryScratch(main.tab_id);
	const children: NativePaneRecord[] = [];
	for (const name of readdirSync(join(directory, "instances")).filter(n => n.endsWith(".json")).sort()) {
		const row = JSON.parse(readFileSync(join(directory, "instances", name), "utf8"));
		if (["closed", "rejected"].includes(row.state) || !row.identity?.pane) continue;
		const record = row.identity as NativePaneRecord;
		if (record.pane.workspace_id !== main.workspace_id || record.pane.tab_id !== main.tab_id) continue;
		if (record.invocation.instanceId !== row.instanceId || name !== `${row.instanceId}.json`) throw new Error("Native grid registry invocation mismatch.");
		const current = panes.find(p => p.pane_id === record.pane.pane_id);
		if (!current) {
			if (panes.some(p => p.terminal_id === record.pane.terminal_id)) throw new Error("Native grid terminal moved without its pane.");
			continue;
		}
		const allowedTab = current.tab_id === main.tab_id || current.tab_id === scratch?.tab_id && scratch.children.includes(current.pane_id);
		if (!allowedTab || current.workspace_id !== main.workspace_id || current.terminal_id !== record.pane.terminal_id || current.tokens?.["native-child"] !== row.instanceId) throw new Error("Native grid child ownership drift. No reflow permitted.");
		children.push(record);
	}
	const known = new Set([main.pane_id, ...children.map(c => c.pane.pane_id)]);
	return { children, foreign: panes.some(p => p.tab_id === main.tab_id && !known.has(p.pane_id)) };
}
async function reflowOwned(main: Pane) {
	const census = gridChildren(main);
	const result = census.foreign ? { reason: "foreign-panes" } : await reconcile(main.tab_id, main.pane_id, census.children.map(c => c.pane.pane_id));
	if (result.reason !== "reconciled") console.warn(`Native grid reflow skipped (${result.reason}) for ${main.tab_id}.`);
}
export function rejectUnallocated(instanceId: string) {
	const directory = process.env.PI_NATIVE_WORKBENCH_DIR;
	if (directory) {
		try {
			const row = JSON.parse(readFileSync(join(directory, "instances", `${instanceId}.json`), "utf8"));
			if (row.identity?.pane) return;
		} catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	}
	nativeInstanceState(instanceId, "rejected");
}
export async function allocateOwned(invocation: NativePaneRecord["invocation"], cwd: string, label?: string): Promise<NativePaneRecord> {
	const main = mainPane();
	return withGridLock(main, async () => {
		const census = gridChildren(main);
		const snapshot = herdr("pane", "layout", "--pane", main.pane_id).layout as Snapshot;
		if (snapshot.zoomed) throw new Error("Native grid allocation skipped (zoomed).");
		if (!census.foreign) planGrid(snapshot.area, main.pane_id, [...census.children.map(c => c.pane.pane_id), `pending-${invocation.instanceId}`]);
		if (census.children.length) await reflowOwned(main);
		const current = herdr("pane", "layout", "--pane", main.pane_id).layout as Snapshot;
		const donors = current.panes.filter(p => census.children.some(c => c.pane.pane_id === p.pane_id)).sort((a, b) => Math.max(b.rect.width, b.rect.height) - Math.max(a.rect.width, a.rect.height));
		const donor = donors[0];
		const direction = donor && donor.rect.height > donor.rect.width ? "down" : "right";
		// Foreign panes stay untouched: subdivide only our main/owned leaf and skip global reflow.
		const target = donor ?? current.panes.find(p => p.pane_id === main.pane_id);
		if (!target || (direction === "down" ? target.rect.height : target.rect.width) < 2) throw new Error("No room to split an owned workbench pane.");
		const ratio = donor || census.foreign ? 0.5 : Math.ceil(current.area.width / 2) / current.area.width;
		const pane = herdr("pane", "split", donor?.pane_id ?? main.pane_id, "--direction", direction, "--ratio", String(ratio), "--cwd", cwd, "--no-focus").pane as Pane;
		if (!pane?.pane_id || !pane.terminal_id || pane.pane_id === main.pane_id || pane.tab_id !== main.tab_id || pane.workspace_id !== main.workspace_id) throw new Error("Native split did not return an exact same-tab child identity.");
		nativeInstanceState(invocation.instanceId, "allocated", { invocation, pane, state: "allocated" });
		const info = herdr("pane", "process-info", "--pane", pane.pane_id).process_info;
		const record: NativePaneRecord = { invocation, pane, shellPid: info.shell_pid, state: "allocated", ...(label ? { label } : {}) };
		logNativePane(record);
		owned(record);
		await reflowOwned(main);
		return record;
	});
}
// A concurrent reflow can park an owned child in the scratch tab while this close waits.
// The journal names that tab, so accept both placements and let the shared lock order the mutation.
const placedTabs = (record: NativePaneRecord): string[] => {
	const scratch = recoveryScratch(record.pane.tab_id);
	return scratch && scratch.children.includes(record.pane.pane_id) ? [record.pane.tab_id, scratch.tab_id] : [record.pane.tab_id];
};
export async function closeOwned(record: NativePaneRecord) {
	if (record.pid && alive(record.pid)) throw new Error("Cannot close native terminal before its host exits.");
	const main = mainPane();
	if (record.pane.tab_id !== main.tab_id || record.pane.workspace_id !== main.workspace_id || record.pane.pane_id === main.pane_id) throw new Error("Native close main/tab identity mismatch.");
	// Wait for the shell before taking the shared grid lock: the idle wait touches no grid state,
	// and holding the lock through it timed out parallel allocations behind closing children.
	if ((herdr("pane", "list").panes as Pane[]).some(p => p.pane_id === record.pane.pane_id)) await awaitIdleShell(record, placedTabs(record));
	await withGridLock(main, async () => {
		if (record.pid && alive(record.pid)) throw new Error("Cannot close native terminal before its host exits.");
		if ((herdr("pane", "list").panes as Pane[]).some(p => p.pane_id === record.pane.pane_id)) {
			owned(record, placedTabs(record));
			const info = herdr("pane", "process-info", "--pane", record.pane.pane_id).process_info;
			if (info.shell_pid !== record.shellPid || info.foreground_processes.some((p: { pid: number }) => p.pid !== record.shellPid)) throw new Error("Native child shell is not idle before close.");
			herdr("pane", "close", record.pane.pane_id);
		}
		if ((herdr("pane", "list").panes as Pane[]).some(p => p.pane_id === record.pane.pane_id || p.terminal_id === record.pane.terminal_id)) throw new Error("Owned native terminal remains after close.");
		record.state = "closed";
		logNativePane(record);
		await reflowOwned(main);
	});
}

export function inspectOwnedState(directory: string, signal: AbortSignal): NativeInspection {
	const blockers: NativeBlocker[] = [];
	let pending = 0;
	let panes: Pane[] | undefined;
	let paneError: string | undefined;
	const instances = resolve(directory, "instances");
	let names: string[];
	try { names = readdirSync(instances).filter(name => name.endsWith(".json")); }
	catch (error) { return { kind: "blocked", blockers: [{ instanceId: "registry", registryPath: instances, reason: "unknown", diagnosis: String(error) }] }; }
	for (const name of names) {
		const instanceId = name.slice(0, -5);
		const registryPath = join(instances, name);
		const block = (reason: NativeBlocker["reason"], diagnosis: string) => blockers.push({ instanceId, registryPath, reason, diagnosis });
		try {
			const row = JSON.parse(readFileSync(registryPath, "utf8"));
			if (!row || row.instanceId !== instanceId || !["preparing", "allocated", "ready", "settled", "closed", "rejected"].includes(row.state)) {
				block("invalid", "Registry JSON has an invalid instance identity or lifecycle state."); continue;
			}
			if (["closed", "rejected"].includes(row.state)) continue;
			const identity = row.identity;
			if (identity == null || (typeof identity === "object" && !identity.pane && identity.pid === undefined && identity.shellPid === undefined && identity.cliPid === undefined)) {
				// ponytail: identity-less allocations wait under the deadline; persist ownership proof before adding fail-fast diagnosis.
				pending++; continue;
			}
			if (typeof identity !== "object" || !identity.pane || !["pane_id", "terminal_id", "tab_id", "workspace_id"].every(key => typeof identity.pane[key] === "string" && identity.pane[key]) || identity.invocation?.instanceId !== instanceId) {
				block("invalid", "Persisted pane or invocation identity is incomplete."); continue;
			}
			if (signal.aborted) { block("unknown", "Ownership inspection cancelled before pane list."); continue; }
			if (!panes && !paneError) {
				try {
					const result = herdr("pane", "list");
					if (!Array.isArray(result?.panes) || !result.panes.every((pane: Pane) => pane && ["pane_id", "terminal_id", "tab_id", "workspace_id"].every(key => typeof pane[key as keyof Pane] === "string") && (pane.tokens === undefined || (pane.tokens !== null && typeof pane.tokens === "object")))) throw new Error("Herdr pane list returned invalid pane identities.");
					panes = result.panes;
				} catch (error) { paneError = `pane list probe failed: ${String(error)}`; }
			}
			if (signal.aborted) { block("unknown", "Ownership inspection cancelled after pane list."); continue; }
			if (paneError) { block("unknown", paneError); continue; }
			const pane = panes!.find(pane => pane.pane_id === identity.pane.pane_id);
			if (pane && (pane.terminal_id !== identity.pane.terminal_id || pane.tab_id !== identity.pane.tab_id || pane.workspace_id !== identity.pane.workspace_id || pane.tokens?.["native-child"] !== instanceId)) {
				block("foreign", "pane list contradicts recorded terminal, tab, workspace, or native-child token. No mutation permitted."); continue;
			}
			let live = false;
			let contradiction: string | undefined;
			for (const [pidKey, startKey] of [["pid", "pidStart"], ["shellPid", "shellStart"], ["cliPid", "cliStart"]] as const) {
				if (identity[pidKey] === undefined) continue;
				const pid = identity[pidKey];
				if (!Number.isSafeInteger(pid) || pid <= 0 || (identity[startKey] !== undefined && typeof identity[startKey] !== "string")) {
					block("invalid", `Invalid recorded ${pidKey} or ${startKey}.`); contradiction = "invalid"; break;
				}
				if (signal.aborted) { contradiction = "Ownership inspection cancelled before process probe."; break; }
				const present = alive(pid);
				if (signal.aborted) { contradiction = "Ownership inspection cancelled after process probe."; break; }
				if (!present) { contradiction = `${pidKey} ${pid} is absent (ESRCH); descendant death is not proven.`; break; }
				live = true;
				if (identity[startKey] !== undefined) {
					if (signal.aborted) { contradiction = "Ownership inspection cancelled before start-time probe."; break; }
					const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
					const start = stat.slice(stat.lastIndexOf(") ") + 2).split(" ")[19];
					if (signal.aborted) { contradiction = "Ownership inspection cancelled after start-time probe."; break; }
					if (start !== identity[startKey]) { contradiction = `${pidKey} ${pid} start time contradicts recorded ${startKey} (PID reuse).`; break; }
				}
			}
			if (contradiction) { if (contradiction !== "invalid") block("unknown", contradiction); continue; }
			if (!pane) { block(live ? "live" : "unknown", `pane list has no recorded pane ${identity.pane.pane_id}; descendant death is not proven.`); continue; }
			pending++;
		} catch (error) {
			block(error instanceof SyntaxError ? "invalid" : "unknown", `Registry or process probe failed: ${String(error)}`);
		}
	}
	if (blockers.length) return { kind: "blocked", blockers };
	return pending ? { kind: "settling", pending } : { kind: "clear" };
}
