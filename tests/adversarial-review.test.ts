import assert from "node:assert/strict";
import { test } from "node:test";
import { generateMultiPerspectiveWorkflow } from "../src/adversarial-review.js";
import { parseWorkflowScript } from "../src/workflow.js";

// Fix 1B: generateMultiPerspectiveWorkflow must return its synthesis under the
// `report` key (not just `synthesis`), matching the other four workflows. The
// background delivery path in task-panel.ts's summarizeResult() only recognizes
// verdict/report/summary — a bare `synthesis` field would fall through to the
// JSON-dump branch and get truncated to ~400 chars. Returning report: synthesis
// makes the synthesized prose flow through cleanly.

test("generateMultiPerspectiveWorkflow returns analysis under the `report` key", () => {
	const body = generateMultiPerspectiveWorkflow("our API design", [
		"technical",
		"security",
	]);
	// The return statement must bind the synthesized prose to `report` so the
	// delivery layer's verdict/report/summary key scan picks it up.
	assert.match(body, /report:\s*synthesis/);
});

test("generateMultiPerspectiveWorkflow still returns analyses alongside report", () => {
	const body = generateMultiPerspectiveWorkflow("topic", ["p1", "p2"]);
	// Both are present in the return: analyses (the raw perspectives) and
	// report (the synthesized prose mapped to the recognized key).
	assert.match(body, /return\s*\{\s*analyses,\s*report:\s*synthesis\s*\}/);
});

test("generateMultiPerspectiveWorkflow maps report: synthesis in the parsed body", () => {
	const { body } = parseWorkflowScript(
		generateMultiPerspectiveWorkflow("topic", ["a", "b", "c"]),
	);
	// Confirm the mapping survives parseWorkflowScript and is the final return.
	assert.match(body, /report:\s*synthesis/);
});
