import assert from "node:assert/strict";
import { test } from "node:test";
import { globToRegExp, matchGlob } from "../src/glob.js";

// ---------------------------------------------------------------------------
// globToRegExp — pattern → RegExp conversion
// ---------------------------------------------------------------------------

test("globToRegExp: literal string matches exactly", () => {
	const re = globToRegExp("foo/bar.ts");
	assert.ok(re.test("foo/bar.ts"));
	assert.ok(!re.test("foo/bar.js"));
	assert.ok(!re.test("x/foo/bar.ts"));
});

test("globToRegExp: * matches within a single segment", () => {
	const re = globToRegExp("src/*.ts");
	assert.ok(re.test("src/index.ts"));
	assert.ok(re.test("src/main.ts"));
	assert.ok(!re.test("src/sub/index.ts")); // * doesn't cross /
	assert.ok(!re.test("src/index.js"));
});

test("globToRegExp: ** matches across segments", () => {
	const re = globToRegExp("**/*.ts");
	assert.ok(re.test("index.ts"));
	assert.ok(re.test("src/index.ts"));
	assert.ok(re.test("a/b/c/index.ts"));
	assert.ok(!re.test("index.js"));
});

test("globToRegExp: **/ matches zero or more leading segments", () => {
	const re = globToRegExp("**/src/*.ts");
	assert.ok(re.test("src/index.ts"));
	assert.ok(re.test("pkg/src/index.ts"));
	assert.ok(re.test("a/b/src/index.ts"));
	assert.ok(!re.test("src/sub/index.ts"));
});

test("globToRegExp: ? matches a single char", () => {
	const re = globToRegExp("file?.ts");
	assert.ok(re.test("file1.ts"));
	assert.ok(re.test("fileA.ts"));
	assert.ok(!re.test("file.ts"));
	assert.ok(!re.test("file10.ts"));
});

test("globToRegExp: {a,b} brace expansion", () => {
	const re = globToRegExp("**/*.{js,ts}");
	assert.ok(re.test("index.js"));
	assert.ok(re.test("index.ts"));
	assert.ok(!re.test("index.py"));
});

test("globToRegExp: {a,b,c} multi-option brace", () => {
	const re = globToRegExp("**/*.{js,jsx,ts,tsx}");
	assert.ok(re.test("app.js"));
	assert.ok(re.test("app.jsx"));
	assert.ok(re.test("app.ts"));
	assert.ok(re.test("app.tsx"));
	assert.ok(!re.test("app.vue"));
});

test("globToRegExp: nested braces in path", () => {
	const re = globToRegExp("src/**/*.{test,spec}.{js,ts}");
	assert.ok(re.test("src/foo.test.js"));
	assert.ok(re.test("src/foo.spec.ts"));
	assert.ok(!re.test("src/foo.test.py"));
});

test("globToRegExp: escapes regex-special chars", () => {
	const re = globToRegExp("file[1].ts");
	assert.ok(re.test("file[1].ts"));
	assert.ok(!re.test("file1.ts"));

	const re2 = globToRegExp("dir/file+name.ts");
	assert.ok(re2.test("dir/file+name.ts"));
	assert.ok(!re2.test("dir/filename.ts"));
});

test("globToRegExp: case-insensitive", () => {
	const re = globToRegExp("**/*.TS");
	assert.ok(re.test("index.ts"));
	assert.ok(re.test("index.TS"));
});

test("globToRegExp: unclosed brace escapes the {", () => {
	const re = globToRegExp("file{.ts");
	// No closing } — the { is treated as a literal
	assert.ok(re.test("file{.ts"));
	assert.ok(!re.test("file.ts"));
	assert.ok(!re.test("fileA.ts"));
});

test("globToRegExp: ** without trailing / matches greedily", () => {
	const re = globToRegExp("src**/*.ts");
	// src** → src followed by .* (greedy), then /*.ts
	// Matches: srcfoo.ts (no dir), srcsub/dir.ts (with dir)
	assert.ok(re.test("srcfoo.ts"));
	assert.ok(re.test("srcsub/dir.ts"));
	assert.ok(!re.test("lib/index.ts"));
});

// ---------------------------------------------------------------------------
// matchGlob — convenience wrapper
// ---------------------------------------------------------------------------

test("matchGlob: returns true on match", () => {
	assert.equal(matchGlob("src/index.ts", "**/*.ts"), true);
});

test("matchGlob: returns false on no match", () => {
	assert.equal(matchGlob("src/index.py", "**/*.ts"), false);
});

test("matchGlob: single-segment * does not cross directories", () => {
	assert.equal(matchGlob("a/b.ts", "*.ts"), false);
	assert.equal(matchGlob("b.ts", "*.ts"), true);
});

test("globToRegExp: double-star slash matches files inside directory (regression)", () => {
	const re = globToRegExp("**/__tests__/**");
	assert.ok(re.test("src/__tests__/util.ts"));
	assert.ok(re.test("__tests__/util.ts"));
	assert.ok(re.test("a/b/__tests__/c/d.ts"));
	assert.ok(!re.test("src/index.ts"));
});
