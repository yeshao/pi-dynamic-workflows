import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { WorkflowAgent } from "../src/agent.js";
import { WorkflowError, WorkflowErrorCode } from "../src/errors.js";
import { WorkflowManager } from "../src/workflow-manager.js";

const SCRIPT = `export const meta = { name: "mgr-test", description: "manager regression" }
const result = await agent("work");
return result;
`;

function makeCwd(): string {
	return mkdtempSync(join(tmpdir(), "pdw-mgr-test-"));
}

function cleanup(manager: WorkflowManager, cwd: string): void {
	try {
		rmSync(manager.getPersistence().getRunsDir(), {
			recursive: true,
			force: true,
		});
	} catch {
		// best-effort
	}
	rmSync(cwd, { recursive: true, force: true });
}

async function waitFor(cond: () => boolean, ms = 1500): Promise<void> {
	const deadline = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > deadline) throw new Error("waitFor timed out");
		await new Promise((r) => setTimeout(r, 5));
	}
}

test("runSync returns the managed run id as result.runId", async () => {
	const cwd = makeCwd();
	const manager = new WorkflowManager({
		cwd,
		agent: { run: async () => "done" },
	});
	try {
		const result = await manager.runSync(SCRIPT);
		const runId = manager.listRuns()[0].runId;
		assert.equal(result.runId, runId);
	} finally {
		cleanup(manager, cwd);
	}
});

test("listRuns reflects a completed run instead of the cached running status", async () => {
	const cwd = makeCwd();
	let started = false;
	let release!: () => void;
	const gate = new Promise<void>((r) => {
		release = r;
	});
	const manager = new WorkflowManager({
		cwd,
		agent: {
			run: async () => {
				started = true;
				await gate;
				return "done";
			},
		},
	});
	try {
		const { runId } = manager.startInBackground(SCRIPT);
		await waitFor(() => started);

		// Populate the disk-list cache while the run is in flight.
		const inFlight = manager.listRuns().find((r) => r.runId === runId);
		assert.equal(inFlight?.status, "running");

		release();
		await waitFor(() => manager.getRun(runId)?.status === "completed");

		const after = manager.listRuns().find((r) => r.runId === runId);
		assert.equal(after?.status, "completed");
	} finally {
		cleanup(manager, cwd);
	}
});

test("resume replays the custom tool set captured at start", async () => {
	const cwd = makeCwd();
	const customTools = [
		{
			name: "web_search",
			label: "Web Search",
			description: "Search the web",
			parameters: { type: "object", properties: {} },
		},
	] as unknown as ToolDefinition[];

	const originalRun = WorkflowAgent.prototype.run;
	const seenToolNames: string[][] = [];
	let calls = 0;
	let releaseFirst!: () => void;
	const firstGate = new Promise<void>((r) => {
		releaseFirst = r;
	});
	WorkflowAgent.prototype.run = function (
		this: WorkflowAgent,
		_prompt: string,
		opts?: unknown,
	) {
		calls++;
		const tools = (this as unknown as { baseTools: ToolDefinition[] })
			.baseTools;
		seenToolNames.push(tools.map((t) => t.name));
		if (calls === 1) {
			return firstGate.then(() => {
				if ((opts as { signal?: AbortSignal })?.signal?.aborted)
					throw new Error("aborted");
				return "first";
			}) as never;
		}
		return Promise.resolve("second") as never;
	};

	const manager = new WorkflowManager({ cwd });
	try {
		const { runId } = manager.startInBackground(SCRIPT, undefined, {
			tools: customTools,
		});
		await waitFor(() => calls === 1);
		assert.deepEqual(seenToolNames[0], ["web_search"]);
		assert.equal(manager.pause(runId), true);

		releaseFirst();
		// Resume only succeeds once the aborted execution has settled.
		let resumed = false;
		const deadline = Date.now() + 1500;
		while (Date.now() < deadline) {
			if (await manager.resume(runId)) {
				resumed = true;
				break;
			}
			await new Promise((r) => setTimeout(r, 5));
		}
		assert.ok(resumed, "resume should succeed once the run settles");
		await waitFor(() => calls === 2);
		assert.deepEqual(
			seenToolNames[1],
			["web_search"],
			"resumed agent must keep the run's custom tools",
		);
	} finally {
		WorkflowAgent.prototype.run = originalRun;
		cleanup(manager, cwd);
	}
});

test("pause keeps the lease until the aborted execution settles and resume refuses mid-flight", async () => {
	const cwd = makeCwd();
	let calls = 0;
	let releaseFirst!: () => void;
	const firstGate = new Promise<void>((r) => {
		releaseFirst = r;
	});
	const manager = new WorkflowManager({
		cwd,
		agent: {
			run: async () => {
				calls++;
				return firstGate.then(() => {
					throw new Error("aborted");
				});
			},
		},
	});
	try {
		const { runId } = manager.startInBackground(SCRIPT);
		await waitFor(() => calls === 1);
		assert.equal(manager.pause(runId), true);

		// The previous execution is still in flight: resume is refused and the
		// lease is still held (a second execution would be overwritten).
		assert.equal(await manager.resume(runId), false);
		assert.equal(manager.getPersistence().acquireRunLease(runId), null);

		releaseFirst();
		let lease = null as null | { runId: string; token: string };
		const deadline = Date.now() + 1500;
		while (!lease && Date.now() < deadline) {
			lease = manager.getPersistence().acquireRunLease(runId);
			if (!lease) await new Promise((r) => setTimeout(r, 5));
		}
		assert.ok(lease, "lease should be released once the execution settles");
		manager.getPersistence().releaseRunLease(lease!);
	} finally {
		cleanup(manager, cwd);
	}
});

test("a failed run persists its terminal state and releases its lease without an error listener", async () => {
	const cwd = makeCwd();
	const manager = new WorkflowManager({
		cwd,
		agent: {
			run: async () => {
				// Non-recoverable: a plain Error is classified recoverable and
				// runWorkflow turns it into a null result instead of failing the run.
				throw new WorkflowError(
					"boom",
					WorkflowErrorCode.AGENT_EXECUTION_ERROR,
					{ recoverable: false },
				);
			},
		},
	});
	try {
		const { runId, promise } = manager.startInBackground(SCRIPT);
		await assert.rejects(
			promise,
			(err: unknown) => err instanceof WorkflowError,
		);
		await waitFor(() => manager.getRun(runId)?.status === "failed");

		assert.equal(manager.getPersistence().load(runId)?.status, "failed");
		const lease = manager.getPersistence().acquireRunLease(runId);
		assert.ok(lease, "lease should be released after failure");
		manager.getPersistence().releaseRunLease(lease!);
	} finally {
		cleanup(manager, cwd);
	}
});

// Regression: workflowFn spread the parent's onAgentJournal into the nested
// run, whose callSeq restarts at 0. The manager keeps one journal entry per
// index, so the nested child's result overwrote the parent's and a resumed
// parent agent was served the nested child's cached result.
test("nested workflow agents do not collide with parent journal indices", async () => {
	const cwd = makeCwd();
	const childScript = `export const meta = { name: "child", description: "child" }
const c = await agent("same task");
return c;`;
	const script = `export const meta = { name: "mgr-nested-journal", description: "nested journal regression" }
const p = await agent("same task");
const child = await workflow(${JSON.stringify(childScript)});
const third = await agent("third task");
return { p, child, third };`;

	let parentCalls = 0;
	let releaseThird!: () => void;
	const thirdGate = new Promise<void>((r) => {
		releaseThird = r;
	});
	const manager = new WorkflowManager({
		cwd,
		agent: {
			run: async (_prompt: string, opts?: { sessionName?: string }) => {
				if (/-nested\d+/.test(opts?.sessionName ?? "")) return "R2";
				parentCalls++;
				if (parentCalls === 1) return "R1";
				return thirdGate.then(() => "R3");
			},
		},
	});
	try {
		const { runId } = manager.startInBackground(script);
		await waitFor(() => parentCalls === 2);

		assert.equal(manager.pause(runId), true);
		releaseThird();
		await waitFor(
			() => (manager.getPersistence().load(runId)?.journal?.length ?? 0) > 0,
		);

		const persistedJournal =
			manager.getPersistence().load(runId)?.journal ?? [];
		const indexes = persistedJournal.map((e) => e.index);
		assert.equal(
			new Set(indexes).size,
			indexes.length,
			"journal indices must be unique across nested runs",
		);
		assert.equal(
			persistedJournal.find((e) => e.index === 0)?.result,
			"R1",
			"parent agent result must not be overwritten by the nested child",
		);

		let resumed = false;
		const deadline = Date.now() + 1500;
		while (Date.now() < deadline) {
			if (await manager.resume(runId)) {
				resumed = true;
				break;
			}
			await new Promise((r) => setTimeout(r, 5));
		}
		assert.ok(
			resumed,
			"resume should succeed once the aborted execution settles",
		);
		await waitFor(() => manager.getRun(runId)?.status === "completed");

		// The result object comes from the vm realm, so compare structurally
		// rather than by prototype.
		assert.equal(
			JSON.stringify(manager.getRun(runId)?.result?.result),
			JSON.stringify({ p: "R1", child: "R2", third: "R3" }),
		);
	} finally {
		cleanup(manager, cwd);
	}
});

// Regression: deleteRun used to drop the run and its file but left the
// in-flight execution running; executeRun's finally re-persisted terminal
// state, so `/workflows rm` reported Removed for a deletion that was silently
// reverted.
test("deleteRun refuses an in-flight run so terminal persist cannot resurrect it", async () => {
	const cwd = makeCwd();
	let started = false;
	let release!: () => void;
	const gate = new Promise<void>((r) => {
		release = r;
	});
	const manager = new WorkflowManager({
		cwd,
		agent: {
			run: async () => {
				started = true;
				await gate;
				return "done";
			},
		},
	});
	try {
		const { runId, promise } = manager.startInBackground(SCRIPT);
		await waitFor(() => started);

		assert.equal(
			manager.deleteRun(runId),
			false,
			"must refuse while in flight",
		);
		assert.equal(manager.getRun(runId)?.status, "running");
		assert.ok(manager.getPersistence().load(runId), "run file must remain");

		release();
		await promise;
		await waitFor(() => manager.getRun(runId)?.status === "completed");

		assert.equal(manager.deleteRun(runId), true);
		assert.equal(manager.getPersistence().load(runId), null);
	} finally {
		cleanup(manager, cwd);
	}
});

// Regression: resume() started a fresh runWorkflow with zeroed spend, so the
// run's tokenBudget could be spent again after a resume.
test("resume keeps the run-wide token budget across the resume", async () => {
	const cwd = makeCwd();
	let calls = 0;
	let started = false;
	let release!: () => void;
	const gate = new Promise<void>((r) => {
		release = r;
	});
	const manager = new WorkflowManager({
		cwd,
		agent: {
			run: async () => {
				calls++;
				started = true;
				await gate;
				return "done";
			},
		},
	});
	try {
		const { runId } = manager.startInBackground(SCRIPT, undefined, {
			tokenBudget: 10,
		});
		await waitFor(() => started);
		assert.equal(manager.pause(runId), true);
		release();

		// Wait for the aborted execution to settle (its lease is released), then
		// record the usage the previous execution had accrued.
		let lease = null as null | { runId: string; token: string };
		const deadline = Date.now() + 1500;
		while (!lease && Date.now() < deadline) {
			lease = manager.getPersistence().acquireRunLease(runId);
			if (!lease) await new Promise((r) => setTimeout(r, 5));
		}
		assert.ok(lease, "lease should be released once the execution settles");
		manager.getPersistence().releaseRunLease(lease!);

		const persisted = manager.getPersistence().load(runId);
		assert.ok(persisted);
		persisted.tokenUsage = {
			input: 10,
			output: 0,
			total: 10,
			cost: 0,
			cacheRead: 0,
			cacheWrite: 0,
		};
		manager.getPersistence().save(persisted);

		assert.equal(await manager.resume(runId), true);
		await waitFor(() => manager.getRun(runId)?.status === "failed");
		assert.equal(
			calls,
			1,
			"budget-exhausted resume must not run another agent",
		);
		assert.equal(
			manager.getRun(runId)?.error?.code,
			WorkflowErrorCode.TOKEN_BUDGET_EXHAUSTED,
		);
	} finally {
		cleanup(manager, cwd);
	}
});

// Regression: runWorkflow emitted onTokenUsage only on success, so pausing
// persisted tokenUsage: undefined and resume() restarted shared.spent at 0.
test("pause persists accrued token usage for resume", async () => {
	const cwd = makeCwd();
	let calls = 0;
	let secondStarted = false;
	let releaseSecond!: () => void;
	const secondGate = new Promise<void>((r) => {
		releaseSecond = r;
	});
	const manager = new WorkflowManager({
		cwd,
		agent: {
			run: async (prompt: string) => {
				calls++;
				if (prompt === "second") {
					secondStarted = true;
					await secondGate;
				}
				return "x".repeat(40);
			},
		},
	});
	try {
		const script = `export const meta = { name: "pause-usage", description: "pause usage regression" }
await agent("first");
await agent("second");
return "ok";
`;
		const { runId } = manager.startInBackground(script);
		await waitFor(() => secondStarted);
		assert.equal(manager.pause(runId), true);
		releaseSecond();

		// Wait for the aborted execution to settle (its lease is released).
		let lease = null as null | { runId: string; token: string };
		const deadline = Date.now() + 1500;
		while (!lease && Date.now() < deadline) {
			lease = manager.getPersistence().acquireRunLease(runId);
			if (!lease) await new Promise((r) => setTimeout(r, 5));
		}
		assert.ok(lease, "lease should be released once the execution settles");

		const persisted = manager.getPersistence().load(runId);
		assert.ok(persisted);
		assert.ok(persisted.tokenUsage, "pause must persist accrued token usage");
		assert.ok(
			persisted.tokenUsage!.total > 0,
			"persisted usage should reflect the completed first agent",
		);
		manager.getPersistence().releaseRunLease(lease!);

		assert.equal(await manager.resume(runId), true);
		await waitFor(() => manager.getRun(runId)?.status === "completed");
		assert.equal(calls, 3, "resume should run only the unfinished second agent");
	} finally {
		cleanup(manager, cwd);
	}
});

// Regression: onAgentEnd/onAgentHistory matched the target row by label +
// status, so two concurrent agents sharing a custom label swapped result/token
// attribution when the earlier-started one finished first.
test("duplicate labels attribute results to their own agent rows", async () => {
	const cwd = makeCwd();
	let releaseSecond!: () => void;
	const secondGate = new Promise<void>((r) => {
		releaseSecond = r;
	});
	const manager = new WorkflowManager({
		cwd,
		agent: {
			run: async (prompt: string) => {
				if (prompt === "second") await secondGate;
				return prompt === "first" ? "result-first" : "result-second";
			},
		},
	});
	try {
		const script = `export const meta = { name: "dup-label", description: "duplicate label regression" }
const results = await parallel([
  () => agent("first", { label: "dup" }),
  () => agent("second", { label: "dup" }),
]);
return results;
`;
		const { runId } = manager.startInBackground(script);
		const snap = () => manager.getSnapshot(runId)!;
		await waitFor(() => snap().agents.some((a) => a.status !== "running"));

		const firstRow = snap().agents.find((a) => a.prompt === "first");
		assert.ok(firstRow, "first agent row should exist");
		assert.equal(
			firstRow!.resultPreview,
			"result-first",
			"first agent must receive its own result",
		);

		releaseSecond();
		await waitFor(() => manager.getRun(runId)?.status === "completed");
		assert.equal(
			snap().agents.find((a) => a.prompt === "first")?.resultPreview,
			"result-first",
		);
		assert.equal(
			snap().agents.find((a) => a.prompt === "second")?.resultPreview,
			"result-second",
		);
	} finally {
		cleanup(manager, cwd);
	}
});

// Regression: recoverStaleRuns() populated _runListCache via listAllRuns(),
// then saved status "paused" without invalidating the cache, so listRuns()
// kept serving the stale "running" state for a disk-only recovered run.
test("recoverStaleRuns invalidates the list cache", () => {
	const cwd = makeCwd();
	const seeder = new WorkflowManager({
		cwd,
		agent: { run: async () => "done" },
	});
	seeder.getPersistence().save({
		runId: "stale-running",
		workflowName: "stale",
		script: 'export const meta = { name: "stale", description: "" }\nreturn 1;',
		status: "running",
		phases: [],
		agents: [],
		logs: [],
		startedAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
	});

	const manager = new WorkflowManager({
		cwd,
		agent: { run: async () => "done" },
	});
	try {
		const run = manager.listRuns().find((r) => r.runId === "stale-running");
		assert.ok(run, "recovered run should be listed");
		assert.equal(run!.status, "paused");
	} finally {
		cleanup(manager, cwd);
	}
});
