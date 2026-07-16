---
name: pi-dynamic-workflows-code-review
description: >
  Delegation-mode code review for pi-dynamic-workflows. Uses the host agent's
  own LLM + tools to review git changes, with deterministic file selection and
  rule resolution from pi-dynamic-workflows' review-rules engine. Use when the
  user asks to review code, review a PR, review staged/unstaged changes, review
  a commit, or compare branches for code quality issues.
license: MIT
compatibility: >
  Requires pi-dynamic-workflows to be installed in Pi. Uses git for diff
  generation.
metadata:
  author: pi-dynamic-workflows
  homepage: https://github.com/QuintinShaw/pi-dynamic-workflows
  version: "1.0.0"
---

# pi-dynamic-workflows Code Review (Delegation Mode)

A delegation-mode skill: pi-dynamic-workflows provides the **deterministic engineering** (file selection, rule resolution, structured output schema) and the **host agent** performs the actual review using its own intelligence and tools.

This mirrors the architecture of [OpenCodeReview](https://github.com/alibaba/open-code-review)'s delegation mode — deterministic × agent hybrid.

## When to use

- User asks to "review my changes", "review this PR", "review commit X", or "compare branches"
- User wants structured findings with category + severity, not just free-text feedback
- User wants per-file rule targeting (e.g. different checklists for Go vs SQL files)

## Workflow

### Step 1: Gather Context

Determine the review target and extract any business context (from commit message, PR title, or user description). This context is passed to reviewers for sharper findings.

### Step 2: Get the Diff

Use git to produce the unified diff. Try candidates in order; first non-empty wins:

```bash
# Workspace changes (staged + unstaged)
git diff HEAD

# Unpushed commits (when workspace is clean)
git diff @{u}..HEAD
git diff origin/main..HEAD

# Explicit range
git diff main..feature

# Single commit
git show abc123

# By path
git diff HEAD -- src/auth/
```

For a GitHub PR: `gh pr diff <number>`

### Step 3: Parse & Filter Files

Split the diff into per-file chunks. Each chunk starts with `diff --git a/<old> b/<new>`.

**Filter out** (don't review):
- Test files: `*_test.go`, `*Test.java`, `*.test.{ts,js}`, `**/spec/**`, etc.
- Generated files: `*.pb.go`, `*.generated.*`, `*.min.js`, `*.lock`
- Vendored: `vendor/**`, `node_modules/**`, `dist/**`, `build/**`
- Files with zero insertions + deletions (no textual change)

### Step 4: Resolve Review Rules

For each reviewable file, resolve its review instruction using the **4-layer priority chain**:

| Priority | Source | Path |
|----------|--------|------|
| 1 (highest) | Explicit rules | Passed at runtime |
| 2 | Project config | `<cwd>/.pi/review-rules.json` |
| 3 | User config | `~/.pi/review-rules.json` |
| 4 (lowest) | Built-in system rules | (built into the engine) |

Each layer's first matching rule (by glob) wins. If `merge_system_rule: true`, the matched system rule is appended to the user rule.

**Built-in system rules** cover: JS/TS, Go, Python, Java/Kotlin, Rust, C/C++, SQL mappers (XML), YAML, Dockerfiles, SQL. Fallback: general-purpose.

**Rule file format** (`.pi/review-rules.json` at project or user level):

```json
{
  "rules": [
    {
      "path": "src/auth/**/*.ts",
      "rule": "All new endpoints must validate JWT, enforce rate limiting, and never log secrets.",
      "merge_system_rule": true
    },
    {
      "path": "**/*mapper*.xml",
      "rule": "Check SQL for injection risks, parameter errors, and missing closing tags."
    }
  ]
}
```

### Step 5: Group Files by Rule

Files sharing the same resolved instruction form a **group**. Each group gets one reviewer pass with its shared rule as a focused checklist. This is more efficient than one finder per generic angle and avoids dumping the entire diff into every agent.

### Step 6: Review Each Group

For each group, read the per-file diffs and review them against the group's resolved rule. Use the host agent's tools (read, grep, etc.) to pull in additional context.

**Output each finding with this structure:**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| file | string | yes | Relative file path |
| line | number | yes | Line number in the new file |
| category | enum | yes | `bug` \| `security` \| `performance` \| `maintainability` \| `test` \| `style` \| `documentation` \| `other` |
| severity | enum | yes | `critical` \| `high` \| `medium` \| `low` |
| summary | string | yes | One-line description |
| failure_scenario | string | yes | What goes wrong and when |
| suggestion | string | no | Short fix suggestion |

### Step 7: Verify

For each finding, determine a 3-way verdict:
- **CONFIRMED** — you can trace the exact failure in the code
- **PLAUSIBLE** — concern is valid but not certain
- **REFUTED** — finding is wrong or already handled

Drop REFUTED findings. Keep CONFIRMED and PLAUSIBLE.

### Step 8: Report

Rank findings by severity (critical → high → medium → low), then by category (bug/security > performance > maintainability > other > style/docs). Write a concise markdown report — one paragraph per finding, grouped by severity, noting total found vs shown.

**Template:**

```markdown
## Code Review Results

**Files reviewed**: N
**Issues found**: X critical / Y high / Z medium / W low

### Critical / High

- **`path/to/file.ts:42`** [bug · high] Brief description
  > Recommendation: How to fix

### Medium

- **`path/to/file.go:88`** [performance · medium] Brief description
  > Recommendation: How to fix (if applicable)

### Low

- ...
```

## Quick Reference

| User says | What to do |
|-----------|-----------|
| "review my changes" | `git diff HEAD` → parse → resolve rules → group → review |
| "review PR 123" | `gh pr diff 123` → parse → resolve rules → group → review |
| "review commit abc123" | `git show abc123` → parse → resolve rules → group → review |
| "review src/auth/" | `git diff HEAD -- src/auth/` → parse → resolve rules → group → review |

## Gotchas

- **Per-file diffs, not whole diff** — send each reviewer only the files in its group, not the entire diff. Caps: 50K chars/file, 200K chars/group.
- **Rule layering** — a layer with rules but no match for a file falls through to system rules (doesn't block them).
- **Category matters** — classifying findings by category produces more actionable reports than free-text severity.
