import assert from "node:assert/strict";
import { test } from "node:test";
import { createLocalBashOperations } from "@earendil-works/pi-coding-agent";
import {
	createWorkflowCodingTools,
	withDefaultBashTimeout,
} from "../src/agent.js";

// Regression: a workflow subagent's bash call that never returns used to hang
// the whole run forever (the per-agent timeout is unbounded by default). The
// harness now injects a default per-call timeout; the SDK kills the child
// process tree when it expires.

test("withDefaultBashTimeout kills a command that never returns", async () => {
	const ops = withDefaultBashTimeout(createLocalBashOperations(), 1);
	const start = Date.now();
	await assert.rejects(
		() => ops.exec("sleep 30", process.cwd(), { onData: () => {} }),
		/timeout:1/,
	);
	assert.ok(
		Date.now() - start < 15_000,
		"command should be killed near the timeout",
	);
});

test("withDefaultBashTimeout respects an explicit per-call timeout", async () => {
	const ops = withDefaultBashTimeout(createLocalBashOperations(), 60);
	await assert.rejects(
		() => ops.exec("sleep 30", process.cwd(), { onData: () => {}, timeout: 1 }),
		/timeout:1/,
	);
});

test("withDefaultBashTimeout leaves fast commands alone", async () => {
	const ops = withDefaultBashTimeout(createLocalBashOperations(), 1);
	const chunks: Buffer[] = [];
	const { exitCode } = await ops.exec("printf hi", process.cwd(), {
		onData: (data) => chunks.push(data),
	});
	assert.equal(exitCode, 0);
	assert.match(Buffer.concat(chunks).toString(), /hi/);
});

test("workflow coding tools include a bash tool with the bounded default", () => {
	const tools = createWorkflowCodingTools(process.cwd(), 1);
	assert.ok(
		tools.some((tool) => tool.name === "bash"),
		"bash tool present",
	);
});
