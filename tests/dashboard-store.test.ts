import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	buildRunSummary,
	renderRunDashboard,
	runSummaryLine,
} from "../src/dashboard.ts";
import type { WorkflowSnapshot } from "../src/display.js";
import { PersistentStore } from "../src/persistent-store.ts";
import type { WorkflowRunResult } from "../src/workflow.js";

function makeResult(
	overrides: Partial<WorkflowRunResult> = {},
): WorkflowRunResult {
	return {
		meta: { name: "test-review", description: "Test workflow" },
		result: { verdict: "approved" },
		logs: [],
		phases: ["Find", "Verify"],
		agentCount: 3,
		durationMs: 5000,
		tokenUsage: {
			input: 1000,
			output: 500,
			total: 1500,
			cost: 0.02,
			cacheRead: 0,
			cacheWrite: 0,
		},
		...overrides,
	};
}

function makeSnapshot(
	overrides: Partial<WorkflowSnapshot> = {},
): WorkflowSnapshot {
	const now = new Date("2024-01-01T00:00:00Z");
	const later = new Date("2024-01-01T00:00:05Z");
	return {
		name: "test-review",
		description: "Test workflow",
		phases: ["Find", "Verify"],
		currentPhase: "Verify",
		logs: [],
		agents: [
			{
				id: 1,
				label: "finder A",
				phase: "Find",
				prompt: "find bugs",
				status: "done",
				tokens: 500,
				endedAt: later,
				startedAt: now,
				model: "claude-sonnet",
			},
			{
				id: 2,
				label: "finder B",
				phase: "Find",
				prompt: "find issues",
				status: "done",
				tokens: 400,
				endedAt: later,
				startedAt: now,
				model: "claude-sonnet",
			},
			{
				id: 3,
				label: "verifier",
				phase: "Verify",
				prompt: "verify findings",
				status: "error",
				tokens: 600,
				endedAt: later,
				startedAt: now,
				model: "claude-opus",
			},
		],
		agentCount: 3,
		runningCount: 0,
		doneCount: 2,
		errorCount: 1,
		tokenUsage: {
			input: 1000,
			output: 500,
			total: 1500,
			cost: 0.02,
			cacheRead: 0,
			cacheWrite: 0,
		},
		...overrides,
	};
}

test("buildRunSummary computes correct aggregates", () => {
	const summary = buildRunSummary(makeResult(), makeSnapshot());
	assert.equal(summary.totalAgents, 3);
	assert.equal(summary.done, 2);
	assert.equal(summary.errors, 1);
	assert.equal(summary.totalTokens, 1500);
	assert.equal(summary.totalCost, 0.02);
	assert.equal(summary.durationMs, 5000);
});

test("buildRunSummary groups agents by phase", () => {
	const summary = buildRunSummary(makeResult(), makeSnapshot());
	assert.ok(summary.agentsPerPhase.has("Find"));
	assert.ok(summary.agentsPerPhase.has("Verify"));
	assert.equal(summary.agentsPerPhase.get("Find")?.length, 2);
	assert.equal(summary.agentsPerPhase.get("Verify")?.length, 1);
});

test("renderRunDashboard includes workflow name and result", () => {
	const dashboard = renderRunDashboard(makeResult(), makeSnapshot());
	assert.ok(dashboard.includes("test-review"));
	assert.ok(dashboard.includes("2/3 done"));
	assert.ok(dashboard.includes("1 errors"));
	assert.ok(dashboard.includes("1.5K tokens"));
	assert.ok(dashboard.includes("$0.02"));
	assert.ok(dashboard.includes("approved"));
});

test("renderRunDashboard shows phase breakdown", () => {
	const dashboard = renderRunDashboard(makeResult(), makeSnapshot());
	assert.ok(dashboard.includes("Find"));
	assert.ok(dashboard.includes("Verify"));
	assert.ok(dashboard.includes("finder A"));
	assert.ok(dashboard.includes("verifier"));
});

test("runSummaryLine formats compactly", () => {
	const line = runSummaryLine(makeResult());
	assert.ok(line.includes("test-review"));
	assert.ok(line.includes("3 agents"));
	assert.ok(line.includes("1.5K tok"));
	assert.ok(line.includes("$0.02"));
	assert.ok(line.includes("5.0s"));
});

test("PersistentStore writes and reads values", () => {
	const dir = mkdtempSync(join(tmpdir(), "pwstore-"));
	try {
		const store = new PersistentStore({ dir, filename: "test.json" });
		store.put("key1", "value1");
		store.put("key2", { nested: true, count: 42 });
		assert.equal(store.get("key1"), "value1");
		assert.deepEqual(store.get("key2"), { nested: true, count: 42 });
		assert.ok(store.has("key1"));
		assert.ok(!store.has("nonexistent"));
		store.dispose();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("PersistentStore persists across instances", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pwstore-"));
	try {
		const store1 = new PersistentStore({ dir, filename: "persist.json" });
		store1.put("persistent-key", "survives-restart");
		await store1.flushPending();
		// Don't dispose — dispose deletes the file. Just let it go out of scope.

		const store2 = new PersistentStore({ dir, filename: "persist.json" });
		assert.equal(store2.get("persistent-key"), "survives-restart");
		store2.dispose();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("PersistentStore delete removes key", () => {
	const dir = mkdtempSync(join(tmpdir(), "pwstore-"));
	try {
		const store = new PersistentStore({ dir, filename: "del.json" });
		store.put("to-delete", "gone");
		assert.ok(store.has("to-delete"));
		const deleted = store.delete("to-delete");
		assert.ok(deleted);
		assert.ok(!store.has("to-delete"));
		store.dispose();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("PersistentStore snapshot returns copy", () => {
	const dir = mkdtempSync(join(tmpdir(), "pwstore-"));
	try {
		const store = new PersistentStore({ dir, filename: "snap.json" });
		store.put("arr", [1, 2, 3]);
		const snap = store.snapshot();
		(snap.arr as number[]).push(4);
		assert.deepEqual(store.get("arr"), [1, 2, 3]);
		store.dispose();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
