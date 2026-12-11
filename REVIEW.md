# pi-dynamic-workflows — Design & Implementation Review

Date: 2026-12-11
Scope: `src/` (TypeScript workflow runtime), `tests/` (node:test via tsx), `README.md`.
Method: static read of the runtime plus `npm run test:unit`; suspected defects are
reproduced before a decision. No network calls.
Test baseline: **94 passed** (`npm run test:unit`).

## 1. Round 0 (2026-12-11) — Operational hazard: an agent timeout does not abort its tool subprocess

**Context.** The twitter-crawler review loop (a saved pi workflow) hung for ~5h
during round 16. One verify subagent ran a bash call that piped a malformed-URL
string into `markdown-it`; the `markdown-it` process spun at ~99% CPU and never
returned. The workflow's per-agent timeout (`DEFAULT_AGENT_TIMEOUT_MS = 600_000`,
`src/config.ts`) did not kill the underlying tool subprocess, so the agent promise
never settled and the whole round blocked. Killing the runaway process unblocked
the round; the loop then continued normally.

**Symptom.** `agent()` returns a promise that never settles. The run's
`updatedAt` stops advancing while the agent status stays `running`. The stuck
process is a grandchild (the bash tool's child), and after the bash wrapper exits
it is no longer a direct child of the pi process, so it keeps spinning.

**Root cause.** Two gaps combined. (1) The per-agent hard timeout is
unbounded by default: `resolveWorkflowToolDefaults` falls back to `null`
(`workflow-tool.ts`), so `withTimeout` never fires and a stalled agent waits
forever. (2) Even when a timeout *is* configured, `withTimeout` only rejected the
race — it did not abort the subagent session, so an in-flight bash child kept
running. The SDK bash tool already kills its process tree on its own `timeout`
parameter or on an abort signal, but the model did not set a timeout and no
abort was propagated. `parallel()` then awaited the agent promise forever.

**Repro.**
1. Run a workflow whose agent executes a non-terminating bash command (the
   observed case: `printf '%s' '[t](https://x.com/a(b（x）)c)' | markdown-it`).
2. Wait past `DEFAULT_AGENT_TIMEOUT_MS` (10 min). The agent stays `running`.
3. `ps` shows the runaway child at ~100% CPU and the run's `updatedAt` is frozen.

**Impact.** One stuck tool call freezes the entire loop indefinitely; the run
never reaches a terminal state and cannot be resumed past that call.

**Fix (applied 2026-12-11).**
- `src/config.ts`: new `DEFAULT_BASH_TIMEOUT_SECONDS = 600`.
- `src/agent.ts`: `withDefaultBashTimeout(operations, seconds)` wraps
  `createLocalBashOperations` so every workflow subagent bash call gets a default
  timeout (the SDK kills the child process tree on expiry); an agent can still
  override it per call. `createWorkflowCodingTools(cwd, seconds?)` builds the
  coding tools with that wrapper and is used for both the shared and per-run
  (worktree) tool sets.
- `src/workflow.ts`: `withTimeout` takes an `onTimeout` callback; the agent call
  creates a per-attempt `AbortController`, propagates the run's external signal
  into it, and aborts it on timeout, so a configured timeout now kills the
  in-flight tool tree instead of leaving it running. The external listener is
  removed in a `finally`.
- Regression tests: `tests/bash-timeout.test.ts` — a never-returning command is
  killed near the timeout, an explicit per-call timeout is respected, fast
  commands pass through, and the bounded bash tool is present.

**Decision.** FIXED. `npm run test:unit` → 116 passed (4 new); `npm run build`
(tsc) → exit 0. The default per-agent timeout stays unbounded (the loop's review
agents legitimately run 15–35 min); the bound is per bash call, which is where
the hang occurred.

## 2. Round log

Subsequent review rounds append their findings and rationale below.

## 3. Round 17 (2026-12-11) — Resume/lease races, structured-output recovery, and gate-suite hermeticity

**Context.** Static read of `src/workflow-manager.ts`, `src/agent.ts`,
`src/run-persistence.ts`, `src/review-rules.ts`, `src/workflow-commands.ts` and
the `tests/` tree, verified with `npm run test:unit` and `npm run build`. No
network calls. Twelve findings (R17-001 … R17-012): ten fixed, two accepted as
owner decisions.

**Findings.**

| id | location | problem | severity | decision | rationale |
| --- | --- | --- | --- | --- | --- |
| R17-001 | `src/workflow-manager.ts:723` | `resume()` drops `ExecOptions`; a resumed `/deep-research` run silently loses its web tools | medium | fix | Reproducible defect in a documented feature; contained to persisted-state shape + resume replay |
| R17-002 | `src/agent.ts:33` | `extractValidated` returns the first balanced span, so a `[link](url)` or `[1]` before the JSON hides a valid object later in the text | medium | fix | Reproducible correctness bug in structured-output recovery; one pure function |
| R17-003 | `src/workflow-manager.ts:559` | `listRuns()` keeps serving a stale `running` status after the run completes | low | fix | Reproducible stale-state defect; small local fix |
| R17-004 | `src/workflow-manager.ts:390` | `executeRun` omits `runId`, so the workflow result/log id does not match the managed run | low | fix | Reproducible ID-mismatch defect; one-line fix |
| R17-005 | `tests/review-rules.test.ts:17` | System-default rule tests read ambient `~/.pi/review-rules.json` | medium | fix | Gate-suite hermeticity defect; small local test fix |
| R17-006 | `tests/workflow-commands.test.ts:7` | Plan-directive test asserts on an inline copy and never calls the real handler | medium | fix | False-confidence gate; small local test fix |
| R17-007 | `src/run-persistence.ts:111` | Lease/save logic untested despite the `fsOverride` hook | medium | fix | Missing coverage on lease/persistence that gates run start/resume |
| R17-008 | `dist/index.js:1` | Tracked `dist/` is stale: the last src commit added modules without running `npm run build` | medium | fix | Reproducible artifact defect; deterministic regeneration |
| R17-009 | `README.md:6` | Test badge claims 679 passing; the actual suite is 94 | low | nofix | Cosmetic published-doc drift; a dynamic badge is a release-tooling choice |
| R17-010 | `package-lock.json:1` | Lockfile is present on disk but untracked | low | nofix | Packaging/scope policy decision, not a code defect |
| R17-011 | `src/workflow-manager.ts:668` | `pause()` releases the lease while the aborted execution is still in flight, so `resume()` starts a second execution the first overwrites | high | fix | High-severity reproducible race; contained to lease lifetime + resume guard |
| R17-012 | `src/workflow-manager.ts:536` | `executeRun` emits `error` on an `EventEmitter` with no guaranteed listener, skipping terminal persist and lease release | medium | fix | Reproducible defect; contained fix |

**Owner rationale (nofix).**

- **R17-009 — README badge.** The badge is a static label (679 vs the suite's 94
  at baseline) and does not affect product behaviour or correctness. A dynamic
  badge is a docs/release-tooling choice, not a code defect; fixing the number
  now would just re-drift. The owner may replace it with a dynamic badge at
  release time.
- **R17-010 — `package-lock.json`.** This needs a packaging/scope decision, not a
  code fix: either commit the lockfile for reproducible installs or deliberately
  add it to `.gitignore`. There is no correctness defect in shipped code; the
  owner decides the lockfile policy.

**Fixes applied.**

- **R17-001 — resume `ExecOptions`.** `src/workflow-manager.ts` (per-run
  `execOptions` map; replay in `resume()`), `src/run-persistence.ts`
  (`PersistedRunState.exec`). Regression test: `tests/workflow-manager.test.ts` →
  "resume replays the custom tool set captured at start". Verified: pass.
- **R17-002 — structured-output recovery.** `src/agent.ts` (`findJsonBlock` →
  `findJsonBlocks`; first candidate that parses and validates wins). Regression
  tests: `tests/agent.test.ts` → "extractValidated recovers JSON after a markdown
  link", "…after a bracketed note", "…skips a non-JSON brace span before the
  JSON", "…recovers JSON when prose contains a quoted brace". Verified: pass.
- **R17-003 — stale `listRuns()`.** `src/workflow-manager.ts` (`listRuns()`
  overlays live runs). Regression test: `tests/workflow-manager.test.ts` →
  "listRuns reflects a completed run instead of the cached running status".
  Verified: pass.
- **R17-004 — `runId` mismatch.** `src/workflow-manager.ts` (pass
  `runId: managed.runId` in `executeRun`). Regression test:
  `tests/workflow-manager.test.ts` → "runSync returns the managed run id as
  result.runId". Verified: pass.
- **R17-005 — ambient rule config.** `tests/review-rules.test.ts` injects
  `NO_AMBIENT = { projectRules: null, userRules: null }`. No new regression test
  (test-only hermeticity fix). Verified: pass.
- **R17-006 — plan-directive test.** `tests/workflow-commands.test.ts` now
  registers the real command and invokes `handler('plan …')`. No new regression
  test (the existing test now exercises the real handler). Verified: pass.
- **R17-007 — persistence coverage.** New `tests/run-persistence.test.ts` (7
  tests via `fsOverride`): "save writes the primary file atomically and load
  round-trips it", "load falls back to the .bak when the primary file is
  corrupt", "list returns saved runs newest-first and skips corrupt files",
  "delete removes the run and its sidecar files, and reports misses", "lease is
  exclusive until released", "acquireRunLease clears a stale lock owned by a
  dead pid", "acquireRunLease refuses while a live process holds the lock".
  Verified: pass.
- **R17-008 — stale `dist/`.** `dist/` regenerated with `npm run build`; the
  entry point now exports `diff-parser`/`glob`/`review-rules` and
  `dist/code-review.js` exposes `FINDING_CATEGORIES`/`FINDING_SEVERITIES`/
  `MAX_FILE_DIFF_CHARS`. No test (artifact regeneration). Verified: build exit 0.
- **R17-011 — pause/resume lease race.** `src/workflow-manager.ts`
  (`inflightRuns` guard; lease released in `executeRun`'s `finally`). Regression
  test: `tests/workflow-manager.test.ts` → "pause keeps the lease until the
  aborted execution settles and resume refuses mid-flight". Verified: pass.
- **R17-012 — unhandled `error` emit.** `src/workflow-manager.ts` (default no-op
  `error` listener; terminal persist + lease release moved into `finally`).
  Regression test: `tests/workflow-manager.test.ts` → "a failed run persists its
  terminal state and releases its lease without an error listener". Verified:
  pass.

**Verification.**

- This round's fix report: `[]` (empty — no structured fix report was supplied;
  the changes above were confirmed directly in the working tree).
- Independent suite: `npm run test:unit` → **112 passed / 0 failed / 0 skipped**
  (baseline 94; +18 regression tests). `npm run build` (tsc) → exit 0.

## 4. Round 18 (2026-12-11) — Tier-ranking inversion, delete/resume state, checkpoint hang, journal collision, JSON-string recovery

**Context.** Static read of `src/model-tier-config.ts`,
`src/workflow-manager.ts`, `src/workflow.ts`, `src/agent.ts`, `src/review-rules.ts`,
`tests/review-rules.test.ts` and `package.json`, verified with `npm run test:unit`
and `npm run build`. No network calls. Twelve findings (R18-001 … R18-012):
nine fixed (two of them duplicates of R18-002/R18-003, fixed together), three
accepted as owner decisions.

**Findings.**

| id | location | problem | severity | decision | rationale |
| --- | --- | --- | --- | --- | --- |
| R18-001 | `src/model-tier-config.ts:71` | `capabilityScore` uses `lower.includes(hint)`; "gemini" contains "mini", so gemini-2.5-pro scores -1 (small) and can be placed below a weaker model | medium | fix | Reproduced: `buildDefaultTierConfig` puts gemini-2.5-pro in small and claude-sonnet-4 in big; violates the documented no-inversion guarantee. Local fix, no documented output change |
| R18-002 | `src/workflow-manager.ts:882` | `deleteRun` drops the run and file but does not abort the in-flight execution; `executeRun`'s finally re-persists terminal state, resurrecting the run and never delivering its result | medium | fix | Reproduced in source: `/workflows rm` reports Removed for a deletion that is silently reverted. Local fix |
| R18-003 | `src/workflow-manager.ts:724` | `resume()` starts a fresh `runWorkflow` with `spent`/`tokenUsage` zeroed and never restores persisted usage, so `tokenBudget` can be spent twice | medium | fix | Confirmed: persisted `tokenUsage` is overwritten with only the resumed portion; `tokenBudget` is documented as a hard run-wide cap. Local fix with regression test |
| R18-004 | `src/workflow.ts:714` | `verify()` drops failed reviewers before computing votes, so one surviving vote can satisfy a 2-reviewer threshold | low | nofix | `verify()` returns `realCount`/`total`, so callers can enforce a quorum explicitly; dropping nulls is intentional resilience. Re-basing the threshold is a product decision, not a clear defect |
| R18-005 | `tests/review-rules.test.ts:13` | `NO_AMBIENT` uses `userRules:null`, but `opts?.userRules ?? getUserRuleFile()` treats null as absent, so ambient `~/.pi/review-rules.json` is still read | medium | fix | Confirmed: 4 tests fail on any machine with a user rule file; the test comment claims hermeticity. Test-only fix, no product behaviour change |
| R18-006 | `package.json:24` | `npm test` gate is broken: `npm run check` (biome) exits 1, so build and unit tests never run | medium | nofix | Pre-existing repo-wide lint/format debt, not introduced by this work; remediation is a repo-wide biome pass plus a formatter/dist-exclude decision. Owner scope decision |
| R18-007 | `src/config.ts:18` | `DEFAULT_TOKEN_BUDGET`, `USER_WORKFLOW_SAVED_DIR`, `WORKFLOW_SETTINGS_FILE` are exported but consumed nowhere | low | nofix | Re-exported public API via `index.ts`; unused internally but removing them is a breaking change. Cosmetic dead code |
| R18-008 | `src/workflow.ts:867` | `checkpoint()` awaits `confirm` with no timeout and ignores the run abort signal, so a never-resolving UI prompt hangs the run forever and holds the lease | high | fix | Confirmed: `checkpointOptions.timeoutMs` is declared and documented but unimplemented; pause/stop/Esc cannot unblock the zombie run. Local fix |
| R18-009 | `src/workflow.ts:669` | `workflowFn` spreads the parent's `onAgentJournal` into the nested run, whose `callSeq` restarts at 0; the manager journals by bare index, so nested agents overwrite parent entries and resume can serve a nested result | high | fix | Confirmed: deterministic resume can return different output. Local fix with regression test |
| R18-010 | `src/agent.ts:32` | `findJsonBlocks` counts every brace/bracket including delimiters inside quoted strings, truncating valid JSON and reporting `SCHEMA_NONCOMPLIANCE` | medium | fix | Reproduced: `extractValidated` returns undefined for `{"a": "}"}` and a URL containing `}`. Local fix |
| R18-011 | `src/workflow-manager.ts:882` | `deleteRun` resurrects via terminal persist and releases the lease early, allowing a second execution of the same runId | medium | fix | Same `deleteRun` defect as R18-002 plus early lease release; fixed together with R18-002 |
| R18-012 | `src/workflow-manager.ts:748` | `resume()` restarts token and phase budgets because prior spend is not restored | medium | fix | Same resume budget defect as R18-003; fixed together with R18-003 |

**Owner rationale (nofix).**

- **R18-004 — `verify()` quorum.** `verify()` returns `realCount` and `total`,
  so a caller that needs a strict quorum can check `total >= reviewers` itself.
  Dropping null results from `parallel()` is intentional resilience: one
  transient reviewer failure should not veto a finding. Re-basing the threshold
  on the requested reviewer count would change verification semantics (a single
  failure would fail the check) and is a product decision, not a clear defect.
  No code change.
- **R18-006 — broken `npm test` gate.** Pre-existing repo-wide lint/format debt,
  not introduced by the current work: a detached worktree at HEAD already
  reports ~117 errors, and `npm run check` fails with 127 errors (~29 src/tests
  files need formatting plus generated `dist`). Remediation is a repo-wide biome
  format/lint pass and a decision to adopt a formatter/exclude `dist`, which is
  not a small, local, surgical change and would bury real diffs. Owner scope
  decision; do not bundle with defect fixes.
- **R18-007 — unused exported constants.** `DEFAULT_TOKEN_BUDGET`,
  `USER_WORKFLOW_SAVED_DIR` and `WORKFLOW_SETTINGS_FILE` are re-exported public
  API via `index.ts` (`export * from './config.js'`); they are unused
  internally, but removing them is a breaking change. Cosmetic dead code.

**Fixes applied.**

- **R18-001 — tier-ranking inversion.** `src/model-tier-config.ts`
  (`SMALL_MODEL_HINTS`/`BIG_MODEL_HINTS` matched via boundary regexes
  `(^|[^a-z])hint([^a-z]|$)`, so "gemini" no longer matches "mini").
  Regression tests: `tests/model-tier-config.test.ts` → "buildDefaultTierConfig
  does not score gemini as a small model", "…still ranks boundary-matched
  mini/flash hints lowest". Verified: pass.
- **R18-002 / R18-011 — delete vs terminal persist.** `src/workflow-manager.ts`
  (`deleteRun` refuses while the run is `running` or in `inflightRuns`, so
  `executeRun`'s finally cannot resurrect it; lease release stays in the
  finally). Regression test: `tests/workflow-manager.test.ts` → "deleteRun
  refuses an in-flight run so terminal persist cannot resurrect it". Verified:
  pass.
- **R18-003 / R18-012 — resume budget.** `src/workflow-manager.ts` and
  `src/workflow.ts` (new `initialTokenUsage` option seeds `shared.spent`/
  `tokenUsage` from persisted `tokenUsage` on resume). Regression test:
  `tests/workflow-manager.test.ts` → "resume keeps the run-wide token budget
  across the resume". Verified: pass.
- **R18-005 — gate-suite hermeticity.** `tests/review-rules.test.ts` (`NO_AMBIENT`
  now uses non-null empty files `{ projectRules: {rules:[]}, userRules: {rules:[]} }`
  so the `??` fallback skips the disk read; the `userRules:null` in the
  injected-project test was replaced too). No new regression test (hermeticity
  fix to existing tests). Verified: pass.
- **R18-008 — checkpoint hang.** `src/workflow.ts` (new `raceCheckpointConfirm`
  races `options.confirm` against `checkpointOptions.timeoutMs` and a one-shot
  `options.signal` abort listener, cleaning up in `finally`). Regression tests:
  `tests/workflow-checkpoint.test.ts` → "checkpoint settles when confirm never
  resolves and timeoutMs expires", "checkpoint settles immediately when the run
  signal aborts". Verified: pass.
- **R18-009 — nested journal collision.** `src/workflow.ts` (`workflowFn`
  overrides `onAgentJournal: undefined` for the nested run so nested agents are
  not written into the parent journal). Regression test:
  `tests/workflow-manager.test.ts` → "nested workflow agents do not collide with
  parent journal indices". Verified: pass.
- **R18-010 — JSON string recovery.** `src/agent.ts` (`findJsonBlocks` scanner
  is string-aware: tracks quote state and backslash escapes, ignoring
  delimiters inside strings). Regression tests: `tests/agent.test.ts` →
  "extractValidated ignores closing braces/brackets inside string values",
  "extractValidated handles escaped quotes inside string values". Verified:
  pass.

**Verification.**

- This round's fix report: `[]` (empty — no structured fix report was supplied;
  the changes above were confirmed directly in the working tree).
- Independent suite: `npm run test:unit` → **126 passed / 0 failed / 0 skipped**
  (exit 0). `npm run build` (tsc) → exit 0, no errors.

## 5. Round 19 (2026-12-11) — Pause/resume token accounting, resume-hash isolation, duplicate-label attribution, stale list cache, structured-output coverage

**Context.** Static read of `src/workflow.ts`, `src/workflow-manager.ts`,
`src/worktree.ts`, `src/structured-output.ts`, `src/agent.ts` and the `tests/`
tree, verified with `npm run test:unit` and `npm run build`. No network
calls. Twelve findings (R19-001 … R19-012): six fixed, six accepted as owner
decisions.

**Findings.**

| id | location | problem | severity | decision | rationale |
| --- | --- | --- | --- | --- | --- |
| R19-001 | `src/workflow-manager.ts:775` | A run paused before completion persists no `tokenUsage`, so `resume()` seeds `initialTokenUsage=undefined` and `shared.spent` starts at 0; a `tokenBudget` can be spent twice | medium | nofix | Duplicate of R19-006: identical root cause (`onTokenUsage` is emitted only at `src/workflow.ts:967` after the script resolves, so a paused run persists `tokenUsage=undefined` and `resume()` seeds `initialTokenUsage=undefined`). Covered by R19-006's fix; no separate change |
| R19-002 | `src/workflow.ts:1142` | `hashAgentCall`'s identity omits `agentOptions.isolation` and the per-call cwd, so adding or removing `isolation:"worktree"` does not invalidate the journal entry on resume | medium | fix | Reproducible resume-correctness defect: the identity (`src/workflow.ts:1149-1157`) omits `agentOptions.isolation`, but `resolvedIsolation` changes the agent's working directory (`src/workflow.ts:491-496`). Adding or removing `isolation:"worktree"` therefore leaves the cached journal result in place on resume, violating the documented "replay only what you changed" contract. Local one-field fix plus a regression test. Note: changing the hash invalidates existing journals once, forcing a one-time re-run on next resume |
| R19-003 | `src/workflow.ts:763` | When all judge agents fail, `judgePanel` returns `{score:0, judgments:[]}` as the best candidate instead of null/undefined | medium | nofix | Consistent with the owner's R18-004 ruling on `verify()`: `judgePanel` returns the judgments array, so a caller can detect zero successful judges (`judgments.length === 0`); score 0 is a defensive default, not a fabricated winner with no signal. Changing the return shape to null/`{ok:false}` is a product/API decision, not a clear defect |
| R19-004 | `src/workflow-manager.ts:184` | `recoverStaleRuns` saves stale runs as paused on disk but does not invalidate `_runListCache`, so `listRuns()`/the navigator still report them as running | low | nofix | Duplicate of R19-008: same `recoverStaleRuns()` list-cache invalidation defect (`workflow-manager.ts:186-192`). Covered by R19-008's one-line fix |
| R19-005 | `src/workflow-manager.ts:470` | `onAgentEnd` matches agent rows by label from the end, so two parallel agents sharing a custom label swap resultPreview/tokens/model when they finish out of start order | low | nofix | Duplicate of R19-007: same duplicate-label result/token attribution defect in `onAgentEnd`/`onAgentHistory` (`workflow-manager.ts:473`). Covered by R19-007's fix |
| R19-006 | `src/workflow.ts:967` | `runWorkflow` emits `onTokenUsage` only after the script returns, so a paused/failed run persists `tokenUsage: undefined`; `resume()` seeds `initialTokenUsage` from that undefined value and `shared.spent` restarts at 0, letting the hard `tokenBudget` be spent again | high | fix | High-severity reproducible defect: `tokenBudget` is documented as a hard run-wide cap, but usage is emitted only after the script resolves (`src/workflow.ts:967`), so `pause()`/`abort` persists `tokenUsage=undefined` and `resume()` seeds `initialTokenUsage=undefined`, restarting `shared.spent` at 0 and letting the budget be spent twice. R18-003's seeding fix is inert for the primary pause case; the existing resume-budget test masks this by manually injecting `persisted.tokenUsage` (`tests/workflow-manager.test.ts:402`) |
| R19-007 | `src/workflow-manager.ts:470` | `onAgentEnd` and `onAgentHistory` locate the target agent by label + status `running`, so two concurrent agents sharing a label receive each other's resultPreview/tokens/model/error when the earlier-started one finishes first | medium | fix | Reproducible run-state attribution defect: `onAgentEnd`/`onAgentHistory` (`src/workflow-manager.ts:473-477`) match by label + status `running`, so two concurrent agents sharing a custom label receive each other's resultPreview/tokens/model when they finish out of start order. The journal is keyed by `callIndex` so workflow output is unaffected, but persisted snapshot/UI telemetry is wrong and the label is only recommended unique, not enforced |
| R19-008 | `src/workflow-manager.ts:184` | `recoverStaleRuns()` populates `_runListCache` via `listAllRuns()`, then saves status `paused` to disk, but never invalidates the cache; `listRuns()` keeps returning the cached `running` state for the recovered run, which is not in `this.runs` so the live overlay cannot correct it | medium | fix | Reproducible stale-state defect: `recoverStaleRuns()` (`src/workflow-manager.ts:186-192`) populates `_runListCache` via `listAllRuns()`, then saves status `paused` to disk without invalidating the cache. `listRuns()` overlays only live runs, so a disk-only recovered run keeps reporting `running` to the navigator/task panel and pause/stop report it missing. R17-003's live overlay does not cover this path |
| R19-009 | `src/worktree.ts:54` | The worktree name is deterministic (runId-callIndex-label), but `git worktree add -b <branch>` fails when a crashed run left the branch/worktree behind; `createWorktree` returns a logged no-op, so a resumed run that should be isolated executes in the shared tree | low | nofix | The documented contract is "Falls back to a logged no-op when isolation isn't possible", and the failure is surfaced via `Worktree.reason`, so a caller can detect it. Auto-recovering would mean force-deleting a branch/worktree that may hold unmerged work from the crashed run — a destructive operation and a product decision, not a clear defect. Low severity; no code change |
| R19-010 | `src/structured-output.ts:22` | `createStructuredOutputTool` and the `agent({schema})` path that installs it are untested; a regression that stops capturing params or stops terminating would silently break structured output for every workflow subagent | medium | fix | Missing regression test for `createStructuredOutputTool` (`src/structured-output.ts`), the documented final-answer channel installed for every `agent({schema})` call (`src/agent.ts:494`). A regression that stops capturing params or stops terminating would silently break structured output for every workflow subagent, and the module is a thin wrapper whose capture/terminate behavior is easy to regress |
| R19-011 | `tests/builtin-commands.test.ts:45` | The parametrized test reports a passing `/code-review` case while executing none of its assertions, so the Fix 2b error-handling behavior for code-review is unguarded | medium | fix | False-confidence gate: `tests/builtin-commands.test.ts:45-46` returns before any assertion for code-review, so the Fix 2b `startInBackground` try/catch behavior is unguarded while `node:test` counts the case as passed. Same class of defect the owner fixed in R17-006 and R18-005 |
| R19-012 | `tests/run-persistence.test.ts:1` | Six regression-test files and the compiled output for three new modules are untracked, so a fresh clone omits 10 passing tests and the `dist/diff-parser.js`, `dist/glob.js`, `dist/review-rules.js` modules that `dist/index.js` re-exports | medium | nofix | Commit/release hygiene, not a code defect: the six untracked tests and regenerated dist are the in-flight R17/R18 change set, and `npm run build` (also `prepublishOnly`) regenerates dist on a fresh clone. Committing `package-lock.json` and `REVIEW.md` is a packaging/scope decision (prior owner decision in REVIEW.md: R17-010 lockfile nofix). No code change |

**Owner rationale (nofix).**

- **R19-001 — pause/resume budget.** Duplicate of R19-006, same root cause
  (`onTokenUsage` emitted only after the script resolves) and same fix. No
  separate change; covered by R19-006.
- **R19-003 — `judgePanel` zero-judge result.** Consistent with the owner's
  R18-004 ruling on `verify()`: `judgePanel` returns the judgments array, so a
  caller can detect zero successful judges (`judgments.length === 0`). Score 0
  is a defensive default, not a fabricated winner with no signal. Returning
  null/`{ok:false}` is a product/API decision, not a clear defect.
- **R19-004 — stale `listRuns()` after recovery.** Duplicate of R19-008 (same
  `recoverStaleRuns()` list-cache invalidation defect); covered by R19-008's
  one-line fix.
- **R19-005 — duplicate-label attribution.** Duplicate of R19-007 (same
  `onAgentEnd`/`onAgentHistory` label-matching defect); covered by R19-007's
  fix.
- **R19-009 — stale worktree branch.** The module documents "Falls back to a
  logged no-op when isolation isn't possible", and `createWorktree` returns
  that no-op with `Worktree.reason` set, so the caller can detect the skipped
  isolation. Auto-recovering would require force-deleting a branch/worktree
  that may hold unmerged work from the crashed run — a destructive operation
  and a product decision, not a clear defect. Low severity; no code change.
- **R19-012 — untracked tests/dist.** Commit/release hygiene, not a code
  defect: the six untracked tests and regenerated `dist/` are the in-flight
  R17/R18 change set, and `npm run build` (also `prepublishOnly`) regenerates
  dist on a fresh clone. Committing `package-lock.json` and `REVIEW.md` is a
  packaging/scope decision (prior owner decision in REVIEW.md: R17-010 lockfile
  nofix). No code change.

**Fixes applied.**

- **R19-002 — resume hash isolation.** `src/workflow.ts` (`hashAgentCall`
  identity now includes `isolation: options.isolation ?? null`). Regression
  test: `tests/workflow-resume-hash.test.ts` → "toggling call-site isolation
  invalidates the journaled result on resume". Verified: pass.
- **R19-006 — pause/resume token budget.** `src/workflow.ts`
  (`options.onTokenUsage?.(shared.tokenUsage)` moved from the success path into
  the `finally` block, so it fires on every terminal path — success, failure,
  pause/abort). Regression test: `tests/workflow-manager.test.ts` → "pause
  persists accrued token usage for resume". Verified: pass.
- **R19-007 — duplicate-label attribution.** `src/workflow.ts`
  (`onAgentStart`/`onAgentEnd`/`onAgentHistory` events now carry `callIndex`) and
  `src/workflow-manager.ts` (`findRunningAgent` matches the snapshot row by
  `callIndex`, falling back to the most-recent running label row for legacy
  events; `callIndex` stored on snapshot agent rows). Regression test:
  `tests/workflow-manager.test.ts` → "duplicate labels attribute results to
  their own agent rows". Verified: pass.
- **R19-008 — stale list cache after recovery.** `src/workflow-manager.ts`
  (`recoverStaleRuns()` calls `this._invalidateListCache()` after the recovery
  loop). Regression test: `tests/workflow-manager.test.ts` →
  "recoverStaleRuns invalidates the list cache". Verified: pass.
- **R19-010 — structured-output coverage.** New `tests/structured-output.test.ts`
  → "createStructuredOutputTool captures validated params and terminates",
  "createStructuredOutputTool honors a custom name". No src change (test-only
  coverage). Verified: pass.
- **R19-011 — `/code-review` error-path test.** `tests/builtin-commands.test.ts`
  registers the code-review case with node:test's
  `{ skip: "needs a real diff to reach startInBackground" }` instead of a bare
  `return`, so the gap is visible instead of green. The case
  "/code-review handler notifies error when startInBackground throws" is now
  reported skipped. Verified: pass (1 skipped, 0 failed).

**Verification.**

- This round's fix report: `[]` (empty — no structured fix report was supplied;
  the changes above were confirmed directly in the working tree).
- Independent suite: `npm run test:unit` → **132 tests / 131 passed / 0 failed /
  1 skipped** (exit 0; the skip is the intentionally skipped `/code-review`
  case from R19-011). `npm run build` (tsc) → exit 0, no errors.
