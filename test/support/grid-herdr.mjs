#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const load = () => JSON.parse(readFileSync(process.env.PI_GRID_STUB_STATE, "utf8"));
export const save = state => writeFileSync(process.env.PI_GRID_STUB_STATE, JSON.stringify(state));
function remove(tree, id) {
	if (tree.type === "pane") return tree.pane_id === id ? undefined : tree;
	const first = remove(tree.first, id), second = remove(tree.second, id);
	return first && second ? { ...tree, first, second } : first ?? second;
}
function insert(tree, target, id, direction, ratio) {
	if (tree.type === "pane") return tree.pane_id === target ? { type: "split", direction, ratio, first: tree, second: { type: "pane", pane_id: id } } : tree;
	return { ...tree, first: insert(tree.first, target, id, direction, ratio), second: insert(tree.second, target, id, direction, ratio) };
}
export function snapshot(state, tab = "tab") {
	const panes = [];
	function walk(tree, rect) {
		if (tree.type === "pane") { panes.push({ pane_id: tree.pane_id, rect }); return; }
		const horizontal = tree.direction === "right", n = Math.round(tree.ratio * (horizontal ? rect.width : rect.height));
		walk(tree.first, { ...rect, ...(horizontal ? { width: n } : { height: n }) });
		walk(tree.second, { ...rect, ...(horizontal ? { x: rect.x + n, width: rect.width - n } : { y: rect.y + n, height: rect.height - n }) });
	}
	walk(state.trees[tab], state.area);
	return { area: state.area, panes, zoomed: !!state.zoomed, tab_id: tab, workspace_id: "workspace" };
}
export function rpc(method, params) {
	const state = load();
	state.calls.push([method, params]);
	let result;
	if (method === "layout.export") result = { layout: { root: state.trees[params.tab_id], zoomed: !!state.zoomed } };
	else if (method === "layout.set_split_ratio") {
		let node = state.trees[params.tab_id];
		for (const side of params.path) node = side ? node.second : node.first;
		if (node.type !== "split") throw new Error("split_not_found");
		node.ratio = params.ratio;
		result = {};
	} else throw new Error(`Unexpected RPC ${method}`);
	save(state);
	return result;
}
export function command(args) {
	const state = load(), [group, verb, id] = args;
	const option = (key, fallback) => args.includes(key) ? args[args.indexOf(key) + 1] : fallback;
	state.calls.push(args);
	let result;
	if (group === "pane" && verb === "get") result = { pane: state.panes[id] };
	else if (group === "pane" && verb === "list") result = { panes: Object.values(state.panes) };
	else if (group === "pane" && verb === "layout") result = { layout: snapshot(state, state.panes[option("--pane")].tab_id) };
	else if (group === "pane" && verb === "process-info") {
		const foreground = state.foreground?.filter(({ pid }) => {
			try { process.kill(pid, 0); return true; }
			catch (error) { if (error.code === "ESRCH") return false; throw error; }
		});
		result = { process_info: { shell_pid: 99999999, foreground_processes: foreground?.length ? foreground : [{ pid: state.busy === option("--pane") ? process.ppid : 99999999 }] } };
	}
	else if (group === "pane" && verb === "report-metadata") {
		state.panes[id].tokens = { "native-child": option("--token").split("=")[1] }; result = {};
	} else if (group === "pane" && verb === "split") {
		const pane = { pane_id: `child-${++state.counter}`, terminal_id: `terminal-${state.counter}`, tab_id: state.panes[id].tab_id, workspace_id: "workspace" };
		state.panes[pane.pane_id] = pane;
		state.trees[pane.tab_id] = insert(state.trees[pane.tab_id], id, pane.pane_id, option("--direction"), Number(option("--ratio")));
		if (state.injectMoveAfterSplit) { delete state.injectMoveAfterSplit; state.failMoveAfterSplit = true; }
		result = { pane };
	} else if (group === "pane" && verb === "run") {
		if (state.failRunResponse) { save(state); throw new Error("injected run response failure after possible acceptance"); }
		result = {};
	} else if (group === "pane" && verb === "close") {
		const pane = state.panes[id]; state.trees[pane.tab_id] = remove(state.trees[pane.tab_id], id); delete state.panes[id]; result = {};
	} else if (group === "tab" && verb === "create") {
		const tab = `scratch-${++state.scratch}`, root = `scratch-root-${state.scratch}`;
		const pane = { pane_id: root, terminal_id: `terminal-${root}`, tab_id: tab, workspace_id: "workspace" };
		state.panes[root] = pane; state.trees[tab] = { type: "pane", pane_id: root }; result = { tab: { tab_id: tab }, root_pane: pane };
	} else if (group === "tab" && verb === "close") {
		for (const pane of Object.values(state.panes)) if (pane.tab_id === id) delete state.panes[pane.pane_id];
		delete state.trees[id]; result = {};
	} else if (group === "pane" && verb === "move") {
		state.moves = (state.moves ?? 0) + 1;
		if (state.failMoveAt === state.moves || state.failMoveAfterSplit) { delete state.failMoveAt; delete state.failMoveAfterSplit; save(state); throw new Error("injected move failure"); }
		const pane = state.panes[id], tab = option("--tab");
		if (pane.tab_id !== tab) {
			state.trees[pane.tab_id] = remove(state.trees[pane.tab_id], id);
			state.trees[tab] = insert(state.trees[tab], option("--target-pane"), id, option("--split"), Number(option("--ratio", "0.5")));
			pane.tab_id = tab;
		}
		result = { changed: true };
	} else throw new Error(`Unexpected stub command ${args.join(" ")}`);
	const geometry = snapshot(state);
	if (!state.panes.foreign && 2 * geometry.panes.find(p => p.pane_id === "main").rect.width < state.area.width) throw new Error("Intermediate main width fell below half");
	save(state);
	return result;
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
	try { process.stdout.write(JSON.stringify({ result: command(process.argv.slice(2)) })); }
	catch (error) { process.stdout.write(JSON.stringify({ error: { message: error.message } })); }
}
