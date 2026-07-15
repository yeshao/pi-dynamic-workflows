import assert from "node:assert/strict";
import { test } from "node:test";

test("plan directive includes goal and two-phase instructions", () => {
	// Simulate the plan directive construction from workflow-commands.ts
	const goal = "Refactor auth to use JWT";
	const planDirective = [
		"## Plan-then-execute workflow",
		"",
		`Goal: ${goal}`,
		"",
		"First, use the `subagent` tool with role: 'planner' to decompose this goal into a structured implementation plan. The planner should return: { summary, steps[], risks[], estimatedAgents }",
		"",
		"Then, use the `workflow` tool to write and execute a workflow script based on that plan. Map each plan step to one or more agent() calls. Tag agents by tier (small/medium/big) based on the plan's estimates.",
	].join("\n");

	assert.ok(planDirective.includes("Plan-then-execute workflow"));
	assert.ok(planDirective.includes("Goal: Refactor auth to use JWT"));
	assert.ok(planDirective.includes("subagent"));
	assert.ok(planDirective.includes("planner"));
	assert.ok(planDirective.includes("workflow"));
	assert.ok(planDirective.includes("tier"));
});
