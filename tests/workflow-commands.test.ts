import assert from "node:assert/strict";
import { test } from "node:test";
import { registerWorkflowCommands } from "../src/workflow-commands.js";
import type { WorkflowManager } from "../src/workflow-manager.js";
import { makeCommandRegistryPi, makeNotifyCtx } from "./helpers/mock-pi.js";

// Regression: this test used to rebuild the plan directive as a local string
// and assert on that copy, so it could never fail against the real handler.
// It now registers the command and invokes the actual /workflows plan path.

test("plan directive includes goal and two-phase instructions", async () => {
	const { pi, commands, sent } = makeCommandRegistryPi();
	const { ctx } = makeNotifyCtx();
	registerWorkflowCommands(pi, {} as unknown as WorkflowManager);

	const handler = commands.find((c) => c.name === "workflows")?.handler;
	assert.ok(handler, "workflows command should be registered");

	const goal = "Refactor auth to use JWT";
	await handler(`plan ${goal}`, ctx);

	const plan = sent.find((m) => m.customType === "workflow-plan");
	assert.ok(plan, "plan handler should send a workflow-plan message");
	assert.ok(plan.content?.includes("Plan-then-execute workflow"));
	assert.ok(plan.content?.includes(`Goal: ${goal}`));
	assert.ok(plan.content?.includes("subagent"));
	assert.ok(plan.content?.includes("planner"));
	assert.ok(plan.content?.includes("workflow"));
	assert.ok(plan.content?.includes("tier"));
});
