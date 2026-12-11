import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import {
	createRunPersistence,
	type FsLayer,
	type PersistedRunState,
} from "../src/run-persistence.js";

// In-memory FsLayer injected through the hook createRunPersistence exposes for
// testing. Covers atomic save, .bak recovery, list/delete, and lease lifecycle.

function enoent(): Error {
	const err = new Error("ENOENT") as Error & { code?: string };
	err.code = "ENOENT";
	return err;
}

class MemFs {
	readonly files = new Map<string, string>();
	readonly dirs = new Set<string>();

	existsSync = (path: string): boolean =>
		this.files.has(path) || this.dirs.has(path);
	mkdirSync = (path: string): void => {
		this.dirs.add(path);
	};
	readdirSync = (dir: string): string[] =>
		[...this.files.keys()]
			.filter((p) => p.startsWith(`${dir}/`))
			.map((p) => p.slice(dir.length + 1));
	readFileSync = (path: string): string => {
		const value = this.files.get(path);
		if (value === undefined) throw enoent();
		return value;
	};
	writeFileSync = (
		path: string,
		data: string | Uint8Array,
		options?: unknown,
	): void => {
		if ((options as { flag?: string } | undefined)?.flag === "wx" && this.files.has(path)) {
			const err = new Error("EEXIST") as Error & { code?: string };
			err.code = "EEXIST";
			throw err;
		}
		this.files.set(path, String(data));
	};
	renameSync = (from: string, to: string): void => {
		const value = this.files.get(from);
		if (value === undefined) throw enoent();
		this.files.delete(from);
		this.files.set(to, value);
	};
	unlinkSync = (path: string): void => {
		if (!this.files.delete(path)) throw enoent();
	};

	asFsLayer(): Partial<FsLayer> {
		return {
			existsSync: this.existsSync,
			mkdirSync: this.mkdirSync,
			readdirSync: this.readdirSync,
			readFileSync: this.readFileSync,
			writeFileSync: this.writeFileSync,
			renameSync: this.renameSync,
			unlinkSync: this.unlinkSync,
		};
	}
}

function makeState(runId: string, overrides: Partial<PersistedRunState> = {}): PersistedRunState {
	return {
		runId,
		workflowName: "test-workflow",
		script: 'export const meta = { name: "test", description: "test" }',
		status: "running",
		phases: [],
		agents: [],
		logs: [],
		startedAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		...overrides,
	};
}

function setup() {
	const fs = new MemFs();
	const persistence = createRunPersistence("/tmp/project", fs.asFsLayer());
	return { fs, persistence, runsDir: persistence.getRunsDir() };
}

test("save writes the primary file atomically and load round-trips it", () => {
	const { fs, persistence, runsDir } = setup();
	const runId = "run-1";
	persistence.save(makeState(runId));

	const primary = join(runsDir, `${runId}.json`);
	assert.ok(fs.existsSync(primary));
	assert.equal(fs.existsSync(`${primary}.tmp`), false);

	const loaded = persistence.load(runId);
	assert.equal(loaded?.runId, runId);
	assert.equal(loaded?.status, "running");
});

test("load falls back to the .bak when the primary file is corrupt", () => {
	const { fs, persistence, runsDir } = setup();
	const runId = "run-bak";
	// The .bak is written every 10th save.
	for (let i = 0; i < 10; i++) persistence.save(makeState(runId, { status: "paused" }));
	const primary = join(runsDir, `${runId}.json`);
	assert.ok(fs.existsSync(`${primary}.bak`));

	fs.writeFileSync(primary, "{corrupt json");
	const loaded = persistence.load(runId);
	assert.equal(loaded?.runId, runId);
	assert.equal(loaded?.status, "paused");
});

test("list returns saved runs newest-first and skips corrupt files", () => {
	const { fs, persistence, runsDir } = setup();
	fs.mkdirSync(runsDir);
	fs.writeFileSync(
		join(runsDir, "older.json"),
		JSON.stringify(makeState("older", { updatedAt: "2026-01-01T00:00:00.000Z" })),
	);
	fs.writeFileSync(
		join(runsDir, "newer.json"),
		JSON.stringify(makeState("newer", { updatedAt: "2026-01-02T00:00:00.000Z" })),
	);
	fs.writeFileSync(join(runsDir, "broken.json"), "not json");

	const listed = persistence.list();
	assert.deepEqual(
		listed.map((r) => r.runId),
		["newer", "older"],
	);
});

test("delete removes the run and its sidecar files, and reports misses", () => {
	const { fs, persistence, runsDir } = setup();
	const runId = "run-del";
	persistence.save(makeState(runId));
	const primary = join(runsDir, `${runId}.json`);
	fs.writeFileSync(`${primary}.bak`, "{}");
	fs.writeFileSync(`${primary}.tmp`, "{}");
	fs.writeFileSync(join(runsDir, `${runId}.lock`), "{}");

	assert.equal(persistence.delete(runId), true);
	assert.equal(fs.existsSync(primary), false);
	assert.equal(fs.existsSync(`${primary}.bak`), false);
	assert.equal(fs.existsSync(`${primary}.tmp`), false);
	assert.equal(fs.existsSync(join(runsDir, `${runId}.lock`)), false);
	assert.equal(persistence.delete(runId), false);
});

test("lease is exclusive until released", () => {
	const { persistence } = setup();
	const runId = "run-lease";
	const first = persistence.acquireRunLease(runId);
	assert.ok(first);
	assert.equal(persistence.acquireRunLease(runId), null);

	persistence.releaseRunLease(first!);
	const second = persistence.acquireRunLease(runId);
	assert.ok(second);
	persistence.releaseRunLease(second!);
});

test("acquireRunLease clears a stale lock owned by a dead pid", () => {
	const { fs, persistence, runsDir } = setup();
	const runId = "run-stale";
	fs.writeFileSync(
		join(runsDir, `${runId}.lock`),
		JSON.stringify({
			runId,
			runPath: join(runsDir, `${runId}.json`),
			pid: 999_999,
			startedAt: "2026-01-01T00:00:00.000Z",
			token: "stale-token",
		}),
	);

	const lease = persistence.acquireRunLease(runId);
	assert.ok(lease, "a dead-pid lock should be reclaimed");
	persistence.releaseRunLease(lease!);
});

test("acquireRunLease refuses while a live process holds the lock", () => {
	const { fs, persistence, runsDir } = setup();
	const runId = "run-live";
	fs.writeFileSync(
		join(runsDir, `${runId}.lock`),
		JSON.stringify({
			runId,
			runPath: join(runsDir, `${runId}.json`),
			pid: process.pid,
			startedAt: "2026-01-01T00:00:00.000Z",
			token: "live-token",
		}),
	);

	assert.equal(persistence.acquireRunLease(runId), null);
});
