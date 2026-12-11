import assert from "node:assert/strict";
import { test } from "node:test";
import { registerBuiltinWorkflows } from "../src/builtin-commands.js";
import type { WorkflowManager } from "../src/workflow-manager.js";
import { makeCommandRegistryPi, makeNotifyCtx } from "./helpers/mock-pi.js";

// Fix 2b: every /<command> handler now wraps manager.startInBackground() in a
// try/catch so a synchronous throw (lease failure, malformed script) surfaces
// as a friendly ctx.ui.notify("error") instead of an opaque pi-level crash.

/**
 * A WorkflowManager double whose startInBackground() always throws — simulating
 * a lease-acquisition failure or a script-parse error. The handlers only call
 * startInBackground, so this is the minimal surface they touch.
 */
function makeThrowingManager(): WorkflowManager {
	return {
		startInBackground: () => {
			throw new Error("Could not acquire workflow run lease for test-run");
		},
	} as unknown as WorkflowManager;
}

const COMMANDS = [
	"deep-research",
	"adversarial-review",
	"code-review",
	"multi-perspective",
	"codebase-audit",
] as const;

for (const name of COMMANDS) {
	// code-review needs a real git diff to reach startInBackground(); with no
	// diff it returns early, so running this case would silently execute none of
	// its assertions while still counting as passed. Skip it explicitly so the
	// gap is visible instead of green.
	test(
		`/${name} handler notifies error when startInBackground throws`,
		{ skip: name === "code-review" ? "needs a real diff to reach startInBackground" : false },
		async () => {
			const { pi, commands } = makeCommandRegistryPi();
			const manager = makeThrowingManager();
			registerBuiltinWorkflows(pi, { cwd: "/tmp", manager });

			const handler = commands.find((c) => c.name === name)?.handler;
			assert.ok(handler, `${name} handler should be registered`);

			const args =
				name === "codebase-audit" ? "src/ check-a check-b" : "some topic";
			const { ctx, notified } = makeNotifyCtx();
			await handler(args, ctx);

			// The handler must catch the throw and notify the user with an error —
			// not let it propagate as an unhandled rejection.
			assert.ok(
				notified.some((n) => n.type === "error"),
				`/${name} should notify on error when startInBackground throws`,
			);
			assert.ok(
				notified.some((n) => n.message.includes("Failed to start")),
				`/${name} error message should mention "Failed to start"`,
			);
		},
	);
}

test("deep-research handler surfaces the command name in the error message", async () => {
	const { pi, commands } = makeCommandRegistryPi();
	const manager = makeThrowingManager();
	registerBuiltinWorkflows(pi, { cwd: "/tmp", manager });

	const handler = commands.find((c) => c.name === "deep-research")?.handler;
	assert.ok(handler, "deep-research handler should be registered");
	const { ctx, notified } = makeNotifyCtx();
	await handler("quantum computing", ctx);

	const error = notified.find((n) => n.type === "error");
	assert.ok(error, "should have an error notification");
	assert.match(
		error!.message,
		/\/deep-research/,
		"error should name the command",
	);
});

test("multi-perspective handler surfaces the command name in the error message", async () => {
	const { pi, commands } = makeCommandRegistryPi();
	const manager = makeThrowingManager();
	registerBuiltinWorkflows(pi, { cwd: "/tmp", manager });

	const handler = commands.find((c) => c.name === "multi-perspective")?.handler;
	assert.ok(handler, "multi-perspective handler should be registered");
	const { ctx, notified } = makeNotifyCtx();
	await handler('"API redesign" technical security', ctx);

	const error = notified.find((n) => n.type === "error");
	assert.ok(error, "should have an error notification");
	assert.match(
		error!.message,
		/\/multi-perspective/,
		"error should name the command",
	);
});
