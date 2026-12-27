import assert from "node:assert/strict";
import { test } from "node:test";
import { planGrid, reconcile, verifyGeometry, type GridIO, type Tree, type Rect } from "../native-host/pane-grid.ts";

const area = { x: 0, y: 0, width: 133, height: 35 };
const ids = ["a", "b", "c", "d", "e", "f"];

test("integer factor grid reserves the odd-width main and distributes leading remainders", () => {
	const plan = planGrid(area, "main", ids);
	assert.equal(plan.rows, 2);
	assert.equal(plan.cols, 3);
	assert.deepEqual(plan.cells, [
		{ x: 67, y: 0, width: 22, height: 18 },
		{ x: 89, y: 0, width: 22, height: 18 },
		{ x: 111, y: 0, width: 22, height: 18 },
		{ x: 67, y: 18, width: 22, height: 17 },
		{ x: 89, y: 18, width: 22, height: 17 },
		{ x: 111, y: 18, width: 22, height: 17 },
	]);
	assert.deepEqual([planGrid(area, "main", ids.slice(0, 5)).rows, planGrid(area, "main", ids.slice(0, 5)).cols], [1, 5]);
	assert.deepEqual([planGrid({ ...area, width: 81, height: 80 }, "main", ids.slice(0, 3)).rows, planGrid({ ...area, width: 81, height: 80 }, "main", ids.slice(0, 3)).cols], [3, 1]);
	assert.deepEqual(planGrid(area, "main", []).root, { type: "pane", pane_id: "main" });
});

class Stub implements GridIO {
	trees = new Map<string, Tree>([["tab", { type: "pane", pane_id: "main" }]]);
	commands: string[][] = [];
	ratios: boolean[][] = [];
	zoomed = false;
	command = (...args: string[]): any => {
		this.commands.push(args);
		if (args[0] === "pane" && args[1] === "list") {
			const panes: any[] = [];
			const walk = (tree: Tree, tab: string) => {
				if (tree.type === "pane") panes.push({ pane_id: tree.pane_id, terminal_id: `term-${tree.pane_id}`, tab_id: tab, workspace_id: "workspace" });
				else { walk(tree.first, tab); walk(tree.second, tab); }
			};
			for (const [tab, tree] of this.trees) walk(tree, tab);
			return { panes };
		}
		if (args[0] === "pane" && args[1] === "layout") return { layout: this.snapshot() };
		if (args[0] === "tab" && args[1] === "create") {
			this.trees.set("scratch", { type: "pane", pane_id: "scratch-root" });
			return { tab: { tab_id: "scratch" }, root_pane: { pane_id: "scratch-root", terminal_id: "term-scratch-root" } };
		}
		if (args[0] === "tab" && args[1] === "close") { this.trees.delete(args[2]); return {}; }
		if (args[0] === "pane" && args[1] === "move") {
			const pane = args[2], tab = args[args.indexOf("--tab") + 1];
			for (const [key, tree] of this.trees) { const next = remove(tree, pane); if (next) this.trees.set(key, next); }
			const target = args.includes("--target-pane") ? args[args.indexOf("--target-pane") + 1] : "scratch-root";
			const direction = args.includes("--split") ? args[args.indexOf("--split") + 1] : "right";
			const ratio = args.includes("--ratio") ? Number(args[args.indexOf("--ratio") + 1]) : 0.5;
			this.trees.set(tab, insert(this.trees.get(tab)!, target, pane, direction as "right" | "down", ratio));
			assert.ok(this.snapshot().panes.find(p => p.pane_id === "main")!.rect.width >= 67);
			return { changed: true };
		}
		throw new Error(`Unexpected stub command ${args.join(" ")}`);
	};
	rpc = async (method: string, params: any): Promise<any> => {
		if (method === "layout.export") return { layout: { root: this.trees.get(params.tab_id) } };
		assert.equal(method, "layout.set_split_ratio");
		let node = this.trees.get(params.tab_id)!;
		for (const side of params.path) { assert.equal(node.type, "split"); node = side ? (node as any).second : (node as any).first; }
		assert.equal(node.type, "split");
		(node as any).ratio = params.ratio;
		this.ratios.push(params.path);
		return {};
	};
	snapshot() {
		const panes: { pane_id: string; rect: Rect }[] = [];
		function walk(tree: Tree, rect: Rect) {
			if (tree.type === "pane") { panes.push({ pane_id: tree.pane_id, rect }); return; }
			const horizontal = tree.direction === "right", extent = horizontal ? rect.width : rect.height;
			const first = Math.round(extent * tree.ratio);
			walk(tree.first, { ...rect, ...(horizontal ? { width: first } : { height: first }) });
			walk(tree.second, { ...rect, ...(horizontal ? { x: rect.x + first, width: extent - first } : { y: rect.y + first, height: extent - first }) });
		}
		walk(this.trees.get("tab")!, area);
		return { area, panes, zoomed: this.zoomed, tab_id: "tab", workspace_id: "workspace" };
	}
}
function remove(tree: Tree, id: string): Tree | undefined {
	if (tree.type === "pane") return tree.pane_id === id ? undefined : tree;
	const first = remove(tree.first, id), second = remove(tree.second, id);
	return first && second ? { ...tree, first, second } : first ?? second;
}
function insert(tree: Tree, target: string, id: string, direction: "right" | "down", ratio: number): Tree {
	if (tree.type === "pane") return tree.pane_id === target ? { type: "split", direction, ratio, first: tree, second: { type: "pane", pane_id: id } } : tree;
	return { ...tree, first: insert(tree.first, target, id, direction, ratio), second: insert(tree.second, target, id, direction, ratio) };
}

test("reconcile rebuilds through one scratch tab, then only sets ratios deepest first", async () => {
	const stub = new Stub();
	let drift: Tree = { type: "pane", pane_id: "a" };
	for (let i = 1; i < ids.length; i++) drift = insert(drift, ids[i - 1], ids[i], "down", 0.5);
	stub.trees.set("tab", { type: "split", direction: "right", ratio: 67 / 133, first: { type: "pane", pane_id: "main" }, second: drift });
	await reconcile("tab", "main", ids, stub);
	assert.deepEqual(stub.snapshot().panes.map(p => [p.pane_id, p.rect]), [
		["main", { x: 0, y: 0, width: 67, height: 35 }],
		["a", { x: 67, y: 0, width: 22, height: 18 }],
		["d", { x: 67, y: 18, width: 22, height: 17 }],
		["b", { x: 89, y: 0, width: 22, height: 18 }],
		["e", { x: 89, y: 18, width: 22, height: 17 }],
		["c", { x: 111, y: 0, width: 22, height: 18 }],
		["f", { x: 111, y: 18, width: 22, height: 17 }],
	]);
	assert.equal(stub.commands.filter(c => c[0] === "tab" && c[1] === "create").length, 1);
	assert.equal(stub.commands.filter(c => c[1] === "move").length, 12);
	assert.deepEqual(stub.commands.filter(c => c[1] === "move").slice(6).map(c => c[2]), ids);
	assert.deepEqual(stub.ratios.at(-1), []);
	const previous = stub.commands.length;
	const expected = stub.snapshot();
	const root = stub.trees.get("tab")!;
	assert.equal(root.type, "split");
	(root as Extract<Tree, { type: "split" }>).ratio = 0.6;
	await reconcile("tab", "main", ids, stub);
	assert.equal(stub.commands.slice(previous).filter(c => ["move", "create", "close"].includes(c[1])).length, 0);
	assert.equal(stub.trees.has("scratch"), false);
	assert.deepEqual(stub.snapshot(), expected);
});

test("foreign panes and zoom skip mutation, and bad geometry is rejected", async () => {
	const stub = new Stub();
	stub.trees.set("tab", insert(stub.trees.get("tab")!, "main", "foreign", "right", 0.4));
	assert.equal((await reconcile("tab", "main", [], stub)).reason, "foreign-panes");
	assert.equal(stub.ratios.length, 0);
	stub.zoomed = true;
	assert.equal((await reconcile("tab", "main", [], stub)).reason, "zoomed");
	assert.throws(() => verifyGeometry(stub.snapshot(), "main", ["foreign"], planGrid(area, "main", ["foreign"])), /geometry|main/i);
});
