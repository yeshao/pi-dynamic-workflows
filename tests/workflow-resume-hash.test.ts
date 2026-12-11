import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runWorkflow, type JournalEntry } from "../src/workflow.js";

// Regression: the resume identity hash omitted call-site isolation, so adding or
// removing isolation: "worktree" replayed the cached result even though the
// agent's working directory changed.

const SCRIPT = `export const meta = { name: "iso-hash", description: "isolation resume hash" }
return await agent("work");
`;

const ISOLATED_SCRIPT = `export const meta = { name: "iso-hash-isolated", description: "isolation resume hash" }
return await agent("work", { isolation: "worktree" });
`;

test("toggling call-site isolation invalidates the journaled result on resume", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "pdw-iso-hash-"));
	try {
		let calls = 0;
		const agent = {
			run: async () => {
				calls++;
				return `result-${calls}`;
			},
		};
		const journal = new Map<number, JournalEntry>();

		const first = await runWorkflow(SCRIPT, {
			cwd,
			agent,
			onAgentJournal: (entry) => journal.set(entry.index, entry),
		});
		assert.equal(calls, 1);
		assert.equal(first.result, "result-1");

		// Control: an unchanged call still replays the journaled result.
		const replayed = await runWorkflow(SCRIPT, { cwd, agent, resumeJournal: journal });
		assert.equal(calls, 1, "unchanged call should replay");
		assert.equal(replayed.result, "result-1");

		const isolated = await runWorkflow(ISOLATED_SCRIPT, {
			cwd,
			agent,
			resumeJournal: journal,
		});
		assert.equal(calls, 2, "changing isolation must miss the journal and re-run");
		assert.equal(isolated.result, "result-2");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
