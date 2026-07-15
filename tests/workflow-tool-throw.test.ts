import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorkflowTool } from "../src/workflow-tool.js";
import { WorkflowError, WorkflowErrorCode } from "../src/errors.js";
import type { WorkflowManager } from "../src/workflow-manager.js";

// Fix 2b (workflow tool path): the background branch of the workflow tool's
// execute() now wraps manager.startInBackground() in try/catch so a synchronous
// throw (lease failure, malformed script) notifies the user and re-throws a
// recoverable WorkflowError instead of crashing opaquely.

const validScript = `export const meta = { name: "demo", description: "demo wf" }
phase('Work')
const a = await agent('do it', { label: 'a' })
return { a }`;

function makeThrowingManager(): WorkflowManager {
	return {
		startInBackground: () => {
			throw new Error("Could not acquire workflow run lease for wf-1");
		},
	} as unknown as WorkflowManager;
}

test("workflow tool background execute notifies and throws WorkflowError when startInBackground throws", async () => {
	const notified: Array<{ message: string; type?: string }> = [];
	const manager = makeThrowingManager();
	const tool = createWorkflowTool({ cwd: "/tmp", manager });

	assert.ok(tool.execute, "tool should have an execute function");

	const ctx = {
		hasUI: true,
		ui: {
			notify: (message: string, type?: string) =>
				notified.push({ message, type }),
		},
	};

	let thrown: unknown;
	try {
		await tool.execute(
			"call-1",
			{ script: validScript, background: true },
			undefined,
			undefined,
			ctx as any,
		);
	} catch (err) {
		thrown = err;
	}

	// Must have notified the user with an error before throwing.
	assert.ok(
		notified.some((n) => n.type === "error"),
		"should notify the user with an error",
	);
	assert.ok(
		notified.some((n) => n.message.includes("Failed to start workflow")),
		"error message should mention 'Failed to start workflow'",
	);

	// Must throw a recoverable WorkflowError, not a raw Error.
	assert.ok(thrown instanceof WorkflowError, "should throw a WorkflowError");
	assert.equal(
		(thrown as WorkflowError).code,
		WorkflowErrorCode.WORKFLOW_ABORTED,
		"error code should be WORKFLOW_ABORTED",
	);
	assert.equal(
		(thrown as WorkflowError).recoverable,
		true,
		"error should be recoverable",
	);
});
