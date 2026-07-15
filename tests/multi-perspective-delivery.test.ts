import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installResultDelivery } from "../src/task-panel.js";
import type { WorkflowManager } from "../src/workflow-manager.js";

// Fix 1 (the multi-perspective delivery bug): the workflow now returns its
// synthesis under the `report` key. This test verifies end-to-end that a
// multi-perspective-style result — `{ analyses, report: "long prose..." }` — is
// delivered with its synthesis prose intact, NOT truncated to the 400-char
// JSON-dump branch (which was the original bug).

interface MockPi extends ExtensionAPI {
	_calls: Array<{ content: string; customType?: string }>;
}

function createMockPi(): MockPi {
	const calls: Array<{ content: string; customType?: string }> = [];
	return {
		sendMessage(msg: unknown, _opts?: unknown) {
			calls.push({
				content: (msg as { content?: string }).content ?? "",
				customType: (msg as { customType?: string }).customType,
			});
		},
		registerTool: () => {},
		on: () => {},
		getActiveTools: () => [],
		setActiveTools: () => {},
		reload: () => Promise.resolve(),
		_calls: calls,
	} as unknown as MockPi;
}

interface MockManager extends EventEmitter {
	getRun: (...args: unknown[]) => unknown;
}

function createMockManager(run: unknown): MockManager {
	const manager = new EventEmitter() as MockManager;
	manager.getRun = () => run;
	return manager;
}

test("multi-perspective result delivers its `report` prose without truncation", () => {
	const synthesisProse =
		"After analyzing from three perspectives — technical, security, and UX — " +
		"the consensus is that the proposed API change is sound but requires additional " +
		"input validation on the boundary endpoints and a revised error contract for " +
		"the public surface. Maintainability is improved by the proposed refactor, " +
		"though on-call burden increases slightly due to the new async path. Overall: " +
		"ship with the noted guardrails in place.";
	const run = {
		runId: "mp-run-1",
		background: true,
		snapshot: { name: "multi_perspective_analysis", agentCount: 3, agents: [] },
		result: {
			agentCount: 3,
			durationMs: 8000,
			tokenUsage: { total: 12000 },
			// This is the multi-perspective return shape: analyses + report: synthesis
			result: {
				analyses: [
					{ perspective: "technical" },
					{ perspective: "security" },
					{ perspective: "UX" },
				],
				report: synthesisProse,
			},
		},
	};

	const pi = createMockPi();
	const manager = createMockManager(run);
	installResultDelivery(pi, manager as unknown as WorkflowManager);
	manager.emit("complete", { runId: "mp-run-1" });

	const calls = pi._calls;
	assert.equal(calls.length, 1, "exactly one result should be delivered");
	assert.equal(calls[0].customType, "workflow-result");
	// The synthesis prose is the whole point — it must appear verbatim in the
	// delivered content, proving summarizeResult picked the `report` key rather
	// than falling through to the truncated JSON dump.
	assert.ok(
		calls[0].content.includes(synthesisProse),
		"full synthesis prose should be delivered",
	);
	assert.ok(
		!/…\(truncated/.test(calls[0].content),
		"content must not be truncated",
	);
});
