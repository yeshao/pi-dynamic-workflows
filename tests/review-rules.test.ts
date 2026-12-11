import assert from "node:assert/strict";
import { test } from "node:test";
import { matchGlob } from "../src/glob.js";
import type { ReviewRuleFile } from "../src/review-rules.js";
import {
	groupFilesByRule,
	resolveRuleForFile,
	resolveRulesForFiles,
} from "../src/review-rules.js";

// Force resolution to ignore any ambient ~/.pi/review-rules.json (and project
// config) so the system-default assertions below are hermetic on dev machines.
// Empty (non-null) files are required: `opts?.userRules ?? getUserRuleFile()`
// treats null as absent and would read the ambient user file.
const NO_AMBIENT = {
	projectRules: { rules: [] },
	userRules: { rules: [] },
};

// ---------------------------------------------------------------------------
// resolveRuleForFile — four-layer priority chain
// ---------------------------------------------------------------------------

test("resolveRuleForFile: system rule matches .ts files by default", () => {
	const resolved = resolveRuleForFile(
		"src/index.ts",
		undefined,
		undefined,
		NO_AMBIENT,
	);
	assert.equal(resolved.layer, "system");
	assert.ok(resolved.instruction.includes("null/undefined"));
});

test("resolveRuleForFile: system rule matches .py files by default", () => {
	const resolved = resolveRuleForFile(
		"app/main.py",
		undefined,
		undefined,
		NO_AMBIENT,
	);
	assert.equal(resolved.layer, "system");
	assert.ok(resolved.instruction.includes("exception handling"));
});

test("resolveRuleForFile: catch-all system rule for unknown extensions", () => {
	const resolved = resolveRuleForFile(
		"README",
		undefined,
		undefined,
		NO_AMBIENT,
	);
	assert.equal(resolved.layer, "system");
	assert.ok(resolved.instruction.includes("logic errors"));
});

test("resolveRuleForFile: explicit rules override system rules", () => {
	const explicit: ReviewRuleFile = {
		rules: [
			{
				path: "**/*.ts",
				rule: "EXPLICIT RULE",
			},
		],
	};
	const resolved = resolveRuleForFile(
		"src/index.ts",
		explicit,
		undefined,
		NO_AMBIENT,
	);
	assert.equal(resolved.layer, "explicit");
	assert.equal(resolved.instruction, "EXPLICIT RULE");
});

test("resolveRuleForFile: explicit rules take priority over project/user", () => {
	const explicit: ReviewRuleFile = {
		rules: [{ path: "**/*.ts", rule: "EXPLICIT" }],
	};
	// Even if project/user rules exist, explicit wins
	const resolved = resolveRuleForFile(
		"src/index.ts",
		explicit,
		"/tmp",
		NO_AMBIENT,
	);
	assert.equal(resolved.layer, "explicit");
	assert.equal(resolved.instruction, "EXPLICIT");
});

test("resolveRuleForFile: first matching rule in a layer wins", () => {
	const explicit: ReviewRuleFile = {
		rules: [
			{ path: "src/*.ts", rule: "FIRST" },
			{ path: "src/index.ts", rule: "SECOND" },
		],
	};
	const resolved = resolveRuleForFile(
		"src/index.ts",
		explicit,
		undefined,
		NO_AMBIENT,
	);
	assert.equal(resolved.instruction, "FIRST");
});

test("resolveRuleForFile: layer with rules but no match falls through to system", () => {
	const explicit: ReviewRuleFile = {
		rules: [{ path: "docs/*.md", rule: "DOC RULE" }],
	};
	// docs rule doesn't match .ts file — fall through to system
	const resolved = resolveRuleForFile(
		"src/index.ts",
		explicit,
		undefined,
		NO_AMBIENT,
	);
	assert.equal(resolved.layer, "system");
});

test("resolveRuleForFile: highest layer with rules blocks lower layers (no cascade)", () => {
	// Regression: when the highest layer has rules but none match, resolution
	// must fall through to system — NOT continue to a lower layer. The old code
	// used `continue` here, which wrongly cascaded to the next layer.
	const explicit: ReviewRuleFile = {
		rules: [{ path: "docs/*.md", rule: "DOC RULE" }],
	};
	// Simulate a lower layer that WOULD match — it must be ignored because
	// the explicit layer is active. We can't easily inject a second on-disk
	// layer in a unit test, so we verify the explicit layer alone falls
	// through to system (the lower layer is irrelevant if the active one
	// doesn't match).
	const resolved = resolveRuleForFile(
		"src/index.ts",
		explicit,
		undefined,
		NO_AMBIENT,
	);
	assert.equal(resolved.layer, "system");
	assert.ok(!resolved.instruction.includes("DOC RULE"));
});

test("resolveRuleForFile: merge_system_rule appends system instruction", () => {
	const explicit: ReviewRuleFile = {
		rules: [
			{
				path: "**/*.ts",
				rule: "CUSTOM",
				merge_system_rule: true,
			},
		],
	};
	const resolved = resolveRuleForFile(
		"src/index.ts",
		explicit,
		undefined,
		NO_AMBIENT,
	);
	assert.equal(resolved.layer, "explicit");
	assert.equal(resolved.merged, true);
	assert.ok(resolved.instruction.includes("CUSTOM"));
	assert.ok(resolved.instruction.includes("null/undefined"));
});

test("resolveRuleForFile: merge_system_rule without specific system match uses catch-all", () => {
	const explicit: ReviewRuleFile = {
		rules: [
			{
				path: "*.custom",
				rule: "CUSTOM ONLY",
				merge_system_rule: true,
			},
		],
	};
	const resolved = resolveRuleForFile(
		"file.custom",
		explicit,
		undefined,
		NO_AMBIENT,
	);
	// The catch-all **/* system rule also matches, so it gets merged in
	assert.ok(resolved.instruction.includes("CUSTOM ONLY"));
	assert.ok(resolved.instruction.includes("logic errors"));
	assert.equal(resolved.merged, true);
});

test("resolveRuleForFile: injected project rules are honored (no disk read)", () => {
	// When pre-loaded rules are passed via opts, they should be used as-is
	// without touching the filesystem. This keeps tests hermetic regardless
	// of any ~/.pi/review-rules.json on the machine.
	const injected: ReviewRuleFile = {
		rules: [{ path: "**/*.ts", rule: "INJECTED PROJECT RULE" }],
	};
	const resolved = resolveRuleForFile("src/index.ts", undefined, undefined, {
		projectRules: injected,
		userRules: { rules: [] },
	});
	assert.equal(resolved.layer, "project");
	assert.equal(resolved.instruction, "INJECTED PROJECT RULE");
});

test("resolveRuleForFile: injected user rules are honored when no higher layer matches", () => {
	const injected: ReviewRuleFile = {
		rules: [{ path: "**/*.py", rule: "INJECTED USER RULE" }],
	};
	const resolved = resolveRuleForFile("app/main.py", undefined, undefined, {
		userRules: injected,
	});
	assert.equal(resolved.layer, "user");
	assert.equal(resolved.instruction, "INJECTED USER RULE");
});

test("resolveRuleForFile: injected rules block system (active layer semantics)", () => {
	// Injected project rules with a non-matching pattern should fall through
	// to system, NOT to injected user rules — same no-cascade guarantee as
	// the on-disk layers.
	const injectedProject: ReviewRuleFile = {
		rules: [{ path: "docs/*.md", rule: "DOC ONLY" }],
	};
	const injectedUser: ReviewRuleFile = {
		rules: [{ path: "**/*.ts", rule: "USER FALLBACK" }],
	};
	const resolved = resolveRuleForFile("src/index.ts", undefined, undefined, {
		projectRules: injectedProject,
		userRules: injectedUser,
	});
	// Project layer is active but doesn't match .ts → system, not user.
	assert.equal(resolved.layer, "system");
	assert.ok(!resolved.instruction.includes("USER FALLBACK"));
});

test("resolveRulesForFiles: passes injected rules through to each file", () => {
	const injected: ReviewRuleFile = {
		rules: [{ path: "**/*.ts", rule: "BATCH INJECTED" }],
	};
	const map = resolveRulesForFiles(
		["src/a.ts", "src/b.ts"],
		undefined,
		undefined,
		{ projectRules: injected },
	);
	assert.equal(map.size, 2);
	assert.equal(map.get("src/a.ts")?.instruction, "BATCH INJECTED");
	assert.equal(map.get("src/b.ts")?.instruction, "BATCH INJECTED");
});

// ---------------------------------------------------------------------------
// resolveRulesForFiles — batch resolution
// ---------------------------------------------------------------------------

test("resolveRulesForFiles: resolves multiple files", () => {
	const map = resolveRulesForFiles(
		["src/index.ts", "app/main.py"],
		undefined,
		undefined,
		NO_AMBIENT,
	);
	assert.equal(map.size, 2);
	assert.ok(map.has("src/index.ts"));
	assert.ok(map.has("app/main.py"));
});

test("resolveRulesForFiles: returns empty map for empty input", () => {
	const map = resolveRulesForFiles([]);
	assert.equal(map.size, 0);
});

// ---------------------------------------------------------------------------
// groupFilesByRule — grouping files that share a rule
// ---------------------------------------------------------------------------

test("groupFilesByRule: groups files with the same system rule", () => {
	const groups = groupFilesByRule(
		["src/a.ts", "src/b.ts", "app/main.py"],
		undefined,
		undefined,
		NO_AMBIENT,
	);
	// .ts files share one rule, .py files share another
	assert.equal(groups.length, 2);

	const tsGroup = groups.find((g) => g.files.includes("src/a.ts"));
	assert.ok(tsGroup);
	assert.ok(tsGroup?.files.includes("src/b.ts"));

	const pyGroup = groups.find((g) => g.files.includes("app/main.py"));
	assert.ok(pyGroup);
});

test("groupFilesByRule: explicit rule groups all matching files", () => {
	const explicit: ReviewRuleFile = {
		rules: [{ path: "**/*.ts", rule: "ALL TS" }],
	};
	const groups = groupFilesByRule(
		["src/a.ts", "src/b.ts", "app/main.py"],
		explicit,
	);
	// .ts files grouped under "ALL TS", .py under system rule
	const tsGroup = groups.find((g) => g.instruction === "ALL TS");
	assert.ok(tsGroup);
	assert.equal(tsGroup?.files.length, 2);
});

test("groupFilesByRule: empty input returns empty array", () => {
	const groups = groupFilesByRule([]);
	assert.equal(groups.length, 0);
});

// ---------------------------------------------------------------------------
// matchGlob — re-exported from review-rules (sanity check)
// ---------------------------------------------------------------------------

test("matchGlob: basic matching via review-rules re-export", () => {
	assert.equal(matchGlob("src/index.ts", "**/*.ts"), true);
	assert.equal(matchGlob("src/index.py", "**/*.ts"), false);
});
