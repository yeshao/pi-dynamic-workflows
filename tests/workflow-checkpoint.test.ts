import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkflowError, WorkflowErrorCode } from "../src/errors.js";
import { runWorkflow } from "../src/workflow.js";

const SCRIPT = `export const meta = { name: "checkpoint", description: "checkpoint regression" }
const reply = await checkpoint("Continue?", { timeoutMs: 50 });
return reply;
`;

// Regression: checkpoint() awaited options.confirm with no timeout and ignored
// the run abort signal, so a never-resolving UI prompt hung the run forever and
// Esc/pause could not unblock it.
test("checkpoint settles when confirm never resolves and timeoutMs expires", async () => {
	const started = Date.now();
	await assert.rejects(
		runWorkflow(SCRIPT, {
			persistLogs: false,
			confirm: () => new Promise(() => {}),
		}),
		(error: unknown) =>
			error instanceof WorkflowError &&
			error.code === WorkflowErrorCode.AGENT_TIMEOUT,
	);
	assert.ok(
		Date.now() - started < 1000,
		"checkpoint should settle shortly after timeoutMs",
	);
});

test("checkpoint settles immediately when the run signal aborts", async () => {
	const controller = new AbortController();
	const started = Date.now();
	const pending = runWorkflow(
		`export const meta = { name: "checkpoint-abort", description: "abort regression" }
const reply = await checkpoint("Continue?");
return reply;
`,
		{
			persistLogs: false,
			signal: controller.signal,
			confirm: () => new Promise(() => {}),
		},
	);
	setTimeout(() => controller.abort(), 20);
	await assert.rejects(
		pending,
		(error: unknown) =>
			error instanceof WorkflowError &&
			error.code === WorkflowErrorCode.WORKFLOW_ABORTED,
	);
	assert.ok(
		Date.now() - started < 1000,
		"checkpoint should settle promptly on abort",
	);
});

test("checkpoint returns the human reply when confirm resolves", async () => {
	const result = await runWorkflow(SCRIPT, {
		persistLogs: false,
		confirm: async () => "yes",
	});
	assert.equal(result.result, "yes");
});
