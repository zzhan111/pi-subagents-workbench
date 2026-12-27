// Issue #96: Herdr 0.9.1 reports a foreground process's identity as `argv` without `argv0`
// (both are optional in its PaneProcessInfoProcess schema). Startup and reconnect use this matcher.
import assert from "node:assert/strict";
import { test } from "node:test";
import { matchesExternalProcess } from "../src/runs/shared/herdr-external-adapters.ts";

const cwd = "/home/u/wt";
// The shape of the live Herdr 0.9.1 response from the issue: argv, no argv0.
const live = { pid: 4242, name: "codex", cwd, argv: ["codex", "--no-alt-screen"] };
const matches = (entry: Record<string, unknown>) => matchesExternalProcess(entry, cwd, "codex");

test("argv[0] identifies the process when Herdr omits argv0", () => {
	assert.equal(matches(live), true);
});

test("argv0 alone still identifies the process", () => {
	assert.equal(matches({ pid: 4242, name: "codex", cwd, argv0: "codex" }), true);
	assert.equal(matches({ ...live, argv0: "codex" }), true);
});

test("missing identity does not match", () => {
	assert.equal(matches({ pid: 4242, name: "codex", cwd }), false);
	assert.equal(matches({ ...live, argv: [] }), false);
});

test("conflicting identities do not match", () => {
	assert.equal(matches({ ...live, argv0: "node" }), false);
	// argv0 is authoritative when present, as in upstream: argv may start with an implementation wrapper.
	assert.equal(matches({ ...live, argv: ["node", "codex"], argv0: "codex" }), true);
	assert.equal(matches({ ...live, argv: ["node", "codex"] }), false);
});

test("malformed identities do not match", () => {
	for (const bad of [{ argv: "codex" }, { argv: [42] }, { argv: ["codex", 1] }, { argv: [null] }, { argv0: 7, argv: undefined }, { argv0: null, argv: ["codex"] }]) {
		assert.equal(matches({ pid: 4242, name: "codex", cwd, ...bad }), false, JSON.stringify(bad));
	}
});

test("other checks still apply with an argv identity", () => {
	assert.equal(matches({ ...live, cwd: "/elsewhere" }), false);
	assert.equal(matches({ ...live, pid: "4242" }), false);
	assert.equal(matches({ ...live, name: "" }), false);
	assert.equal(matches({ ...live, name: "co\u0007dex" }), false);
	assert.equal(matchesExternalProcess(live, cwd, "cursor-agent"), false);
	// A path-qualified argv[0] is not the canonical basename; the check stays exact.
	assert.equal(matches({ ...live, argv: ["/usr/local/bin/codex"] }), false);
});

test("several processes carrying the identity are all reported, so callers can refuse ambiguity", () => {
	const rows = [live, { ...live, pid: 4243 }, { ...live, pid: 4244, argv0: "codex", argv: undefined }];
	assert.equal(rows.filter(matches).length, 3);
});
