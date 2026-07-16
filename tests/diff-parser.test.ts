import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileDiff } from "../src/diff-parser.js";
import {
	DEFAULT_EXCLUDE_PATTERNS,
	filterReviewableFiles,
	isDefaultExcluded,
	parsePerFileDiffs,
} from "../src/diff-parser.js";

// ---------------------------------------------------------------------------
// parsePerFileDiffs — splitting a unified diff into per-file chunks
// ---------------------------------------------------------------------------

function diffFor(filePath: string, body: string): string {
	return `diff --git a/${filePath} b/${filePath}
--- a/${filePath}
+++ b/${filePath}
@@ -1,3 +1,3 @@
${body}`;
}

test("parsePerFileDiffs: single file, modified", () => {
	const diff = diffFor(
		"src/index.ts",
		` context
-removed
+added
 context`,
	);
	const files = parsePerFileDiffs(diff);
	assert.equal(files.length, 1);
	assert.equal(files[0].path, "src/index.ts");
	assert.equal(files[0].status, "modified");
	assert.equal(files[0].insertions, 1);
	assert.equal(files[0].deletions, 1);
});

test("parsePerFileDiffs: counts multiple insertions and deletions", () => {
	const diff = diffFor(
		"src/util.ts",
		` a
-removed1
-removed2
-removed3
+added1
+added2
 b`,
	);
	const files = parsePerFileDiffs(diff);
	assert.equal(files[0].insertions, 2);
	assert.equal(files[0].deletions, 3);
});

test("parsePerFileDiffs: added file", () => {
	const diff = `diff --git a/src/new.ts b/src/new.ts
new file mode 100644
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,2 @@
+line1
+line2`;
	const files = parsePerFileDiffs(diff);
	assert.equal(files.length, 1);
	assert.equal(files[0].status, "added");
	assert.equal(files[0].insertions, 2);
	assert.equal(files[0].deletions, 0);
});

test("parsePerFileDiffs: deleted file", () => {
	const diff = `diff --git a/src/old.ts b/src/old.ts
deleted file mode 100644
--- a/src/old.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-line1
-line2`;
	const files = parsePerFileDiffs(diff);
	assert.equal(files.length, 1);
	assert.equal(files[0].status, "deleted");
	assert.equal(files[0].insertions, 0);
	assert.equal(files[0].deletions, 2);
});

test("parsePerFileDiffs: renamed file", () => {
	const diff = `diff --git a/src/old.ts b/src/new.ts
similarity index 100%
rename from src/old.ts
rename to src/new.ts
--- a/src/old.ts
+++ b/src/new.ts
@@ -1 +1 @@
-old
+new`;
	const files = parsePerFileDiffs(diff);
	assert.equal(files.length, 1);
	assert.equal(files[0].path, "src/new.ts");
	assert.equal(files[0].status, "renamed");
});

test("parsePerFileDiffs: multiple files", () => {
	const diff =
		diffFor(
			"src/a.ts",
			` a
-x
+y`,
		) +
		"\n" +
		diffFor(
			"src/b.ts",
			` a
-p
+q`,
		);
	const files = parsePerFileDiffs(diff);
	assert.equal(files.length, 2);
	assert.equal(files[0].path, "src/a.ts");
	assert.equal(files[1].path, "src/b.ts");
});

test("parsePerFileDiffs: MINUS_RE fix — context lines are NOT counted as deletions", () => {
	// Regression test for the inverted-regex bug: /[^-]/ matched every
	// non-'-' line (including context), massively over-counting deletions.
	// The fix /^-[^-]/ only matches true deletion lines.
	const diff = diffFor(
		"src/file.ts",
		` context line 1
 context line 2
 context line 3
-this is the only deletion
 context line 4
 context line 5`,
	);
	const files = parsePerFileDiffs(diff);
	assert.equal(
		files[0].deletions,
		1,
		"only the true deletion line should count",
	);
	assert.equal(files[0].insertions, 0);
});

test("parsePerFileDiffs: binary file has zero insertions/deletions", () => {
	const diff = `diff --git a/image.png b/image.png
new file mode 100644
Binary files /dev/null and b/image.png differ`;
	const files = parsePerFileDiffs(diff);
	assert.equal(files.length, 1);
	assert.equal(files[0].insertions, 0);
	assert.equal(files[0].deletions, 0);
});

test("parsePerFileDiffs: empty diff returns empty array", () => {
	assert.equal(parsePerFileDiffs("").length, 0);
});

test("parsePerFileDiffs: diff text includes headers (valid diff itself)", () => {
	const diff = diffFor(
		"src/x.ts",
		` a
-b
+c`,
	);
	const files = parsePerFileDiffs(diff);
	assert.ok(files[0].diff.startsWith("diff --git"));
	assert.ok(files[0].diff.includes("--- a/src/x.ts"));
});

// ---------------------------------------------------------------------------
// filterReviewableFiles — dropping excluded + no-change files
// ---------------------------------------------------------------------------

test("filterReviewableFiles: drops test files", () => {
	const files: FileDiff[] = [
		{
			path: "src/index.ts",
			diff: "x",
			status: "modified",
			insertions: 1,
			deletions: 0,
		},
		{
			path: "src/index.test.ts",
			diff: "y",
			status: "modified",
			insertions: 1,
			deletions: 0,
		},
	];
	const result = filterReviewableFiles(files);
	assert.equal(result.length, 1);
	assert.equal(result[0].path, "src/index.ts");
});

test("filterReviewableFiles: drops node_modules and dist", () => {
	const files: FileDiff[] = [
		{
			path: "node_modules/foo/index.js",
			diff: "a",
			status: "modified",
			insertions: 1,
			deletions: 0,
		},
		{
			path: "dist/bundle.js",
			diff: "b",
			status: "modified",
			insertions: 1,
			deletions: 0,
		},
	];
	assert.equal(filterReviewableFiles(files).length, 0);
});

test("filterReviewableFiles: drops no-change modified files", () => {
	const files: FileDiff[] = [
		{
			path: "src/unchanged.ts",
			diff: "z",
			status: "modified",
			insertions: 0,
			deletions: 0,
		},
	];
	assert.equal(filterReviewableFiles(files).length, 0);
});

test("filterReviewableFiles: keeps added/deleted files even with 0 line changes", () => {
	const files: FileDiff[] = [
		{
			path: "src/empty-new.ts",
			diff: "n",
			status: "added",
			insertions: 0,
			deletions: 0,
		},
	];
	assert.equal(filterReviewableFiles(files).length, 1);
});

test("filterReviewableFiles: keeps migration files", () => {
	const files: FileDiff[] = [
		{
			path: "db/migrations/001_init.sql",
			diff: "x",
			status: "modified",
			insertions: 5,
			deletions: 0,
		},
	];
	assert.equal(filterReviewableFiles(files).length, 1);
	assert.equal(
		filterReviewableFiles(files)[0].path,
		"db/migrations/001_init.sql",
	);
});

test("filterReviewableFiles: preserves order", () => {
	const files: FileDiff[] = [
		{
			path: "src/c.ts",
			diff: "c",
			status: "modified",
			insertions: 1,
			deletions: 0,
		},
		{
			path: "src/a.ts",
			diff: "a",
			status: "modified",
			insertions: 1,
			deletions: 0,
		},
		{
			path: "src/b.ts",
			diff: "b",
			status: "modified",
			insertions: 1,
			deletions: 0,
		},
	];
	const result = filterReviewableFiles(files);
	assert.deepEqual(
		result.map((f) => f.path),
		["src/c.ts", "src/a.ts", "src/b.ts"],
	);
});

// ---------------------------------------------------------------------------
// isDefaultExcluded — the default exclude patterns
// ---------------------------------------------------------------------------

test("isDefaultExcluded: matches .test.ts files", () => {
	assert.equal(isDefaultExcluded("src/index.test.ts"), true);
	assert.equal(isDefaultExcluded("src/deep/nested/index.test.ts"), true);
});

test("isDefaultExcluded: matches __tests__ directories", () => {
	assert.equal(isDefaultExcluded("src/__tests__/util.ts"), true);
});

test("isDefaultExcluded: matches vendor paths", () => {
	assert.equal(isDefaultExcluded("vendor/lib.js"), true);
	assert.equal(isDefaultExcluded("node_modules/lodash/index.js"), true);
});

test("isDefaultExcluded: matches generated files", () => {
	assert.equal(isDefaultExcluded("src/api.gen.ts"), true);
	assert.equal(isDefaultExcluded("proto/api.pb.go"), true);
});

test("isDefaultExcluded: matches .lock and minified files", () => {
	assert.equal(isDefaultExcluded("yarn.lock"), true);
	assert.equal(isDefaultExcluded("dist/app.min.js"), true);
});

test("isDefaultExcluded: does NOT exclude normal source files", () => {
	assert.equal(isDefaultExcluded("src/index.ts"), false);
	assert.equal(isDefaultExcluded("src/utils/helper.js"), false);
	assert.equal(isDefaultExcluded("README.md"), false);
});

test("isDefaultExcluded: does NOT exclude migration files", () => {
	// Migrations are real source code that should be reviewed. The old
	// **/migrations/** pattern silently dropped them before rules resolved,
	// making any migration-targeted review rule a dead rule.
	assert.equal(isDefaultExcluded("db/migrations/001_init.sql"), false);
	assert.equal(isDefaultExcluded("src/migrations/2024_add_users.py"), false);
});

test("DEFAULT_EXCLUDE_PATTERNS is non-empty", () => {
	assert.ok(DEFAULT_EXCLUDE_PATTERNS.length > 0);
});
