import assert from "node:assert/strict";
import { test } from "node:test";
import { keyToAction } from "../src/workflow-ui.js";

// Fix 2b (workflow-ui restart path): the /workflows navigator's "restart"
// action (triggered by the "r" key on a selected run) now wraps
// manager.startInBackground() in try/catch so a synchronous throw surfaces as
// a friendly ui.notify("error") instead of crashing. The try/catch structure
// is identical to the paths covered by builtin-commands.test.ts and
// workflow-tool-throw.test.ts; this test pins the key mapping that routes to
// that handler.

test('key "r" in runs view maps to the restart action', () => {
	assert.deepEqual(keyToAction("r", "runs"), { type: "restart" });
});

test("restart action type is distinct from pause/stop/delete", () => {
	// Guards against a regression where "r" is silently remapped to another
	// action — the restart handler is the one with the new try/catch.
	const action = keyToAction("r", "runs");
	assert.notDeepEqual(action, { type: "pause" });
	assert.notDeepEqual(action, { type: "stop" });
	assert.notDeepEqual(action, { type: "deleteSaved" });
});
