import { createConnection } from "node:net";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { writePrivateAtomicJson } from "../src/shared/atomic-json.ts";
import { execFileSync } from "node:child_process";

export function herdr(...args: string[]) {
	const output = execFileSync(process.env.HERDR_BIN_PATH ?? "herdr", args, { encoding: "utf8", timeout: 10000 });
	if (!output.trim()) {
		if (["report-metadata", "report-agent", "run", "close"].includes(args[1]!)) return {};
		throw new Error(`Herdr returned no JSON for ${args.slice(0, 2).join(" ")}.`);
	}
	const reply = JSON.parse(output);
	if (reply.error) throw new Error(JSON.stringify(reply.error));
	return reply.result;
}

export interface Rect { x: number; y: number; width: number; height: number }
export type Tree = { type: "pane"; pane_id: string } | { type: "split"; direction: "right" | "down"; ratio: number; first: Tree; second: Tree };
export interface Snapshot { area: Rect; panes: { pane_id: string; rect: Rect }[]; zoomed: boolean; tab_id: string; workspace_id: string }
export interface GridIO { command(...args: string[]): any; rpc(method: string, params: Record<string, unknown>): Promise<any> }
export interface GridPlan { rows: number; cols: number; cells: Rect[]; root: Tree; ratios: { path: boolean[]; ratio: number }[] }
interface Scratch { tab_id: string; pane_id: string; terminal_id: string; children: string[] }

export function gridRpc(method: string, params: Record<string, unknown>): Promise<any> {
	return new Promise((resolve, reject) => {
		const endpoint = process.env.HERDR_SOCKET_PATH;
		if (!endpoint) { reject(new Error("Native grid requires HERDR_SOCKET_PATH.")); return; }
		const socket = createConnection(endpoint);
		let buffer = "";
		const finish = (error?: Error, value?: unknown) => { socket.destroy(); error ? reject(error) : resolve(value); };
		socket.setTimeout(10000, () => finish(new Error(`Herdr ${method} timed out.`)));
		socket.on("error", error => finish(error));
		socket.on("end", () => finish(new Error(`Herdr ${method} ended before a response.`)));
		socket.on("connect", () => socket.write(JSON.stringify({ id: "native-grid", method, params }) + "\n"));
		socket.on("data", chunk => {
			buffer += chunk.toString("utf8");
			if (buffer.length > 2 * 1024 * 1024) { finish(new Error("Herdr grid response exceeded its bound.")); return; }
			const end = buffer.indexOf("\n");
			if (end < 0) return;
			try {
				const reply = JSON.parse(buffer.slice(0, end));
				if (reply.id !== "native-grid" || reply.error || !reply.result) throw new Error(`Herdr ${method}: ${JSON.stringify(reply.error ?? reply)}`);
				finish(undefined, reply.result);
			} catch (error) { finish(error as Error); }
		});
	});
}
const production: GridIO = { command: herdr, rpc: gridRpc };
const parts = (extent: number, count: number) => Array.from({ length: count }, (_, i) => Math.floor(extent / count) + (i < extent % count ? 1 : 0));

export function planGrid(area: Rect, main: string, children: readonly string[]): GridPlan {
	if (![area.width, area.height].every(n => Number.isSafeInteger(n) && n > 0) || new Set([main, ...children]).size !== children.length + 1) throw new Error("Invalid native grid dimensions or identities.");
	const count = children.length, mainWidth = Math.ceil(area.width / 2), width = area.width - mainWidth;
	if (!count) return { rows: 0, cols: 0, cells: [], root: { type: "pane", pane_id: main }, ratios: [] };
	let rows = 1, cols = count, best = -1, aspect = Infinity;
	for (let r = 1; r <= count; r++) {
		if (count % r) continue;
		const c = count / r, w = width / c, h = area.height / r;
		const score = Math.min(Math.floor(w), Math.floor(h)), distance = Math.abs(Math.log(w / h));
		if (score > best || score === best && distance < aspect) { rows = r; cols = c; best = score; aspect = distance; }
	}
	if (best < 1) throw new Error("Native grid does not fit in the available terminal cells.");
	const widths = parts(width, cols), heights = parts(area.height, rows), cells: Rect[] = [];
	let y = area.y;
	for (const height of heights) {
		let x = area.x + mainWidth;
		for (const width of widths) { cells.push({ x, y, width, height }); x += width; }
		y += height;
	}
	function column(col: number, row: number): Tree {
		const first: Tree = { type: "pane", pane_id: children[row * cols + col]! };
		return row === rows - 1 ? first : { type: "split", direction: "down", ratio: heights[row]! / heights.slice(row).reduce((a, b) => a + b, 0), first, second: column(col, row + 1) };
	}
	function columns(col: number): Tree {
		const first = column(col, 0);
		return col === cols - 1 ? first : { type: "split", direction: "right", ratio: widths[col]! / widths.slice(col).reduce((a, b) => a + b, 0), first, second: columns(col + 1) };
	}
	const root: Tree = { type: "split", direction: "right", ratio: mainWidth / area.width, first: { type: "pane", pane_id: main }, second: columns(0) };
	const ratios: GridPlan["ratios"] = [];
	function walk(tree: Tree, path: boolean[]) {
		if (tree.type === "pane") return;
		walk(tree.first, [...path, false]); walk(tree.second, [...path, true]);
		ratios.push({ path, ratio: tree.ratio });
	}
	walk(root, []);
	ratios.sort((a, b) => b.path.length - a.path.length);
	return { rows, cols, cells, root, ratios };
}
function sameTopology(a: Tree, b: Tree): boolean {
	if (a.type === "pane") return b.type === "pane" && a.pane_id === b.pane_id;
	return b.type === "split" && a.direction === b.direction && sameTopology(a.first, b.first) && sameTopology(a.second, b.second);
}
function leaves(tree: Tree): string[] {
	if (tree?.type === "pane" && typeof tree.pane_id === "string") return [tree.pane_id];
	if (tree?.type !== "split" || !["right", "down"].includes(tree.direction)) throw new Error("Invalid exported native layout tree.");
	return [...leaves(tree.first), ...leaves(tree.second)];
}
export function verifyGeometry(snapshot: Snapshot, main: string, children: readonly string[], plan: GridPlan) {
	const rect = snapshot.panes.find(p => p.pane_id === main)?.rect;
	const area = snapshot.area;
	if (!rect || 2 * rect.width < area.width || rect.x !== area.x || rect.y !== area.y || rect.height !== area.height) throw new Error("Native grid main geometry violates the half-width bound.");
	if (snapshot.panes.length !== children.length + 1 || new Set(snapshot.panes.map(p => p.pane_id)).size !== snapshot.panes.length) throw new Error("Native grid geometry membership changed.");
	const childRects = children.map((id, i) => {
		const actual = snapshot.panes.find(p => p.pane_id === id)?.rect, target = plan.cells[i];
		if (!actual || actual.x < rect.x + rect.width || ["x", "y", "width", "height"].some(k => Math.abs(actual[k as keyof Rect] - target![k as keyof Rect]) > 1)) throw new Error(`Native child ${id} geometry differs from its target.`);
		return actual;
	});
	for (const dimension of ["width", "height"] as const) {
		const values = childRects.map(r => r[dimension]);
		if (values.length && Math.max(...values) - Math.min(...values) > 1) throw new Error("Native child dimensions are unequal.");
	}
	const all = [rect, ...childRects];
	for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) {
		const a = all[i], b = all[j];
		if (a!.x < b!.x + b!.width && b!.x < a!.x + a!.width && a!.y < b!.y + b!.height && b!.y < a!.y + a!.height) throw new Error("Native grid rectangles overlap.");
	}
}
function journalPath(tab: string): string | undefined {
	const directory = process.env.PI_NATIVE_WORKBENCH_DIR;
	return directory ? join(directory, `grid-${createHash("sha256").update(JSON.stringify([process.env.HERDR_SOCKET_PATH, tab])).digest("hex")}.json`) : undefined;
}
export function recoveryScratch(tab: string): Scratch | undefined {
	const file = journalPath(tab);
	return file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Scratch : undefined;
}

export async function reconcile(tab: string, main: string, children: readonly string[], io: GridIO = production): Promise<{ reason: "reconciled" | "zoomed" | "foreign-panes" }> {
	const snapshot = io.command("pane", "layout", "--pane", main).layout as Snapshot;
	const exported = await io.rpc("layout.export", { tab_id: tab });
	if (snapshot.zoomed || exported.layout.zoomed) return { reason: "zoomed" };
	const allowed = new Set([main, ...children]);
	if (snapshot.panes.some(p => !allowed.has(p.pane_id)) || leaves(exported.layout.root).some(id => !allowed.has(id))) return { reason: "foreign-panes" };
	if (snapshot.tab_id !== tab || !snapshot.panes.some(p => p.pane_id === main)) throw new Error("Native grid tab identity changed.");
	const plan = planGrid(snapshot.area, main, children);
	let scratch = recoveryScratch(tab);
	const checkScratch = (value: Scratch) => {
		const panes = io.command("pane", "list").panes as { pane_id: string; terminal_id: string; tab_id: string; workspace_id: string }[];
		const root = panes.find(p => p.pane_id === value.pane_id);
		const tabPanes = panes.filter(p => p.tab_id === value.tab_id);
		if (!root) {
			// The recorded scratch root is gone. If the scratch tab is empty, the
			// journal is stale (tab was closed out-of-band, e.g. a user closing the
			// visible pi-layout-scratch tab or a tab-close timeout after the server
			// already closed it): discard the journal and rebuild from a fresh tab.
			if (!tabPanes.length) { const file = journalPath(tab); if (file && existsSync(file)) unlinkSync(file); return; }
			throw new Error("Native scratch identity changed. No mutation permitted.");
		}
		if (root.terminal_id !== value.terminal_id || root.tab_id !== value.tab_id || root.workspace_id !== snapshot.workspace_id) throw new Error("Native scratch identity changed. No mutation permitted.");
		if (tabPanes.some(p => p.pane_id !== value.pane_id && !children.includes(p.pane_id))) throw new Error("Native scratch contains foreign panes. No mutation permitted.");
	};
	if (scratch) {
		const hadJournal = existsSync(journalPath(tab) ?? "");
		checkScratch(scratch);
		if (hadJournal && !existsSync(journalPath(tab) ?? "")) scratch = undefined;
	}
	if (!sameTopology(exported.layout.root, plan.root)) {
		if (!children.length) throw new Error("Native main is not alone after last-child close.");
		if (!scratch) {
			const created = io.command("tab", "create", "--workspace", snapshot.workspace_id, "--label", "pi-layout-scratch", "--no-focus");
			if (!created.tab?.tab_id || !created.root_pane?.pane_id) throw new Error("Herdr did not return scratch identities.");
			scratch = { tab_id: created.tab.tab_id, pane_id: created.root_pane.pane_id, terminal_id: created.root_pane.terminal_id, children: [...children] };
			const file = journalPath(tab);
			if (file) writePrivateAtomicJson(file, scratch);
		}
		for (const child of children) io.command("pane", "move", child, "--tab", scratch.tab_id, "--split", "right", "--target-pane", scratch.pane_id, "--no-focus");
		for (let i = 0; i < children.length; i++) {
			const row = Math.floor(i / plan.cols), col = i % plan.cols;
			const target = i === 0 ? main : row === 0 ? children[i - 1]! : children[i - plan.cols]!;
			const direction = row === 0 ? "right" : "down";
			const ratio = i === 0 ? Math.ceil(snapshot.area.width / 2) / snapshot.area.width : row === 0
				? plan.cells[i - 1]!.width / plan.cells.slice(i - 1, plan.cols).reduce((n, r) => n + r.width, 0)
				: plan.cells[i - plan.cols]!.height / (snapshot.area.y + snapshot.area.height - plan.cells[i - plan.cols]!.y);
			io.command("pane", "move", children[i]!, "--tab", tab, "--split", direction, "--target-pane", target, "--ratio", String(ratio), "--no-focus");
		}
	}
	for (const { path, ratio } of plan.ratios) await io.rpc("layout.set_split_ratio", { tab_id: tab, path, ratio });
	verifyGeometry(io.command("pane", "layout", "--pane", main).layout, main, children, plan);
	if (scratch) {
		checkScratch(scratch);
		const remaining = io.command("pane", "list").panes as { pane_id: string; tab_id: string }[];
		if (remaining.some(p => p.tab_id === scratch.tab_id && p.pane_id !== scratch.pane_id)) throw new Error("Native scratch still hosts a child. Tab retained.");
		io.command("tab", "close", scratch.tab_id);
		const file = journalPath(tab);
		if (file && existsSync(file)) unlinkSync(file);
	}
	return { reason: "reconciled" };
}
