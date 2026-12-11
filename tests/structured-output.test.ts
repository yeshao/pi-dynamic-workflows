import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";
import { createStructuredOutputTool } from "../src/structured-output.js";

// Regression coverage for the subagent final-answer channel: agent({ schema })
// installs this tool and resolves the run from what it captures, so a change
// that stops capturing params or stops terminating silently breaks every
// structured-output subagent.

const schema = Type.Object({
	ok: Type.Boolean(),
	note: Type.Optional(Type.String()),
});

test("createStructuredOutputTool captures validated params and terminates", async () => {
	const capture: { value: { ok: boolean; note?: string } | undefined; called: boolean } = {
		value: undefined,
		called: false,
	};
	const tool = createStructuredOutputTool({ schema, capture });

	const result = (await tool.execute("call-1", { ok: true, note: "done" })) as {
		terminate?: boolean;
		details?: unknown;
	};

	assert.equal(capture.called, true);
	assert.deepEqual(capture.value, { ok: true, note: "done" });
	assert.equal(result.terminate, true, "tool call must terminate the subagent turn");
});

test("createStructuredOutputTool honors a custom name", () => {
	const capture = { value: undefined as unknown, called: false };
	const tool = createStructuredOutputTool({ schema, capture, name: "final_answer" });
	assert.equal(tool.name, "final_answer");
});
