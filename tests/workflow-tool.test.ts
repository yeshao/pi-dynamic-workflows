import assert from "node:assert/strict";
import { test } from "node:test";
import { buildPlanPreview, estimateAgentCount } from "../src/workflow-tool.js";

test("estimateAgentCount counts top-level agent() calls", () => {
	const script = `export const meta = { name: "test", description: "test" }
const a1 = await agent("task 1");
const a2 = await agent("task 2");
const a3 = await agent("task 3");
`;
	assert.equal(estimateAgentCount(script), 3);
});

test("estimateAgentCount ignores agent preceded by dot or word char", () => {
	const script = `export const meta = { name: "test", description: "test" }
const fn = () => myAgent();
const obj = { agent: "not a call" };
`;
	assert.equal(estimateAgentCount(script), 0);
});

test("estimateAgentCount handles parallel() fan-out", () => {
	const script = `export const meta = { name: "test", description: "test" }
await parallel([
  () => agent("a"),
  () => agent("b"),
  () => agent("c"),
]);
`;
	// The () => arrow functions before agent( should not confuse the count
	assert.equal(estimateAgentCount(script), 3);
});

test("estimateAgentCount handles empty script", () => {
	assert.equal(estimateAgentCount(""), 0);
});

test("buildPlanPreview includes name and description", () => {
	const preview = buildPlanPreview(
		{ name: "code_review", description: "Multi-angle code review" },
		7,
	);
	assert.ok(preview.includes("code_review"));
	assert.ok(preview.includes("Multi-angle code review"));
	assert.ok(preview.includes("7"));
});

test("buildPlanPreview includes phases when present", () => {
	const preview = buildPlanPreview(
		{
			name: "test",
			description: "test",
			phases: [{ title: "Find" }, { title: "Verify" }, { title: "Report" }],
		},
		5,
	);
	assert.ok(preview.includes("Find"));
	assert.ok(preview.includes("Verify"));
	assert.ok(preview.includes("Report"));
});

test("buildPlanPreview handles zero agents", () => {
	const preview = buildPlanPreview(
		{ name: "empty", description: "no agents" },
		0,
	);
	assert.ok(preview.includes("unknown"));
});
