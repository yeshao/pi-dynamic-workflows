# pi-dynamic-workflow — improvement plan + `/code-review` freeze fix

Scope: (1) a prioritized plan to bring pi-dynamic-workflow closer to Claude Code's
dynamic workflows, informed by [open-multi-agent](https://github.com/open-multi-agent/open-multi-agent)
(OMA) and your design docs under `~/pi-dynamic-workflows`; (2) root-cause + fix for the
TUI freeze after `/code-review`.

---

## 0. Where the project actually stands

Your design docs (`DESIGN.md`, `DESIGN-REVIEW.md`, `ARCH-01-ANALYSIS.md`, dated May 2026)
describe a **role/strategy orchestrator** (planner→executor→verifier, hardcoded strategies)
and conclude that `createAgentSession` isn't reachable from an extension (ARCH-01, "CRITICAL —
invalidates the design").

The **shipped code went a different and better way**, and ARCH-01 is moot: `src/agent.ts`
uses `createAgentSession` directly from the SDK, and orchestration is **code-mode** —
the model writes a JS script that calls `agent()` / `parallel()` / `pipeline()` / `phase()`
in a `vm` sandbox, with journaled resume, per-tier model routing, and a background tool.

That is *exactly* Claude Code's dynamic-workflows model: Claude writes a JS orchestration
script; a runtime runs it in the background while the session stays responsive; subagents
fan out in parallel, results are cross-checked before folding in, and orchestration stays
**out of the conversation context** (results live in script variables, not chat). See
[Anthropic's write-up](https://claude.com/blog/introducing-dynamic-workflows-in-claude-code)
and the [Claude Code workflows docs](https://code.claude.com/docs/en/workflows).

So the core engine is already close. The gaps are fidelity gaps — and the single biggest one
is the bug you hit: **the bundled commands break the "session stays responsive" property.**
Treat the design docs as historical; the plan below targets the shipped code-mode engine.

---

## 1. The `/code-review` freeze — root cause

**Symptom:** after `/code-review`, the pi TUI stops reacting to new commands/input.

**It is not the review logic** (`code-review.ts` is a clean fan-out: 7 finders → per-candidate
verify → 1 synthesis, no loops/deadlock). It's architectural.

The bundled commands run the workflow **inline in the command handler**:

```
// builtin-commands.ts (code-review, and identically deep-research /
// adversarial-review / multi-perspective / codebase-audit)
await runWorkflow(generateCodeReviewWorkflow(), { cwd, args, tools, onPhase })
```

In the pi SDK, a slash command is executed **inside `prompt()`** and awaited before the input
loop continues:

- `agent-session.js:784` → `await this._tryExecuteExtensionCommand(text)`
- `_tryExecuteExtensionCommand` → `agent-session.js:914` → `await command.handler(args, ctx)`

So `prompt()` doesn't resolve until the entire multi-agent review finishes, and the interactive
loop awaits `prompt()` → **the whole TUI is blocked for the full run.** Three things make it
worse:

1. **No abort.** `runWorkflow` is called with **no `signal`**. Extension commands run *before*
   the `isStreaming` gate and never set `_isAgentRunActive`, so Esc's `session.abort()` →
   `agent.abort()` has nothing to cancel — the detached subagents keep going.
2. **No timeout.** `DEFAULT_AGENT_TIMEOUT_MS = null` (`config.ts`). If any subagent stalls on
   the provider, the handler **never returns** → permanent freeze, not just "slow."
3. **Foreground by design mismatch.** The `workflow` *tool* doesn't freeze because it calls
   `manager.startInBackground()` and returns immediately. The bundled *commands* bypass the
   manager entirely (`runWorkflow` directly) — so no background, no task panel, no `/workflows`
   entry, no cancel.

All five bundled commands share this shape; `/code-review` is just the one you ran.

### The fix

Route the bundled commands through the **same background manager the tool uses**, so the turn
ends immediately, the run shows in the task panel / `/workflows`, it's cancellable via
`/workflows stop`, and the report is delivered back on completion via the existing
`installResultDelivery`. Concretely:

1. Give `registerBuiltinWorkflows` the shared `manager` (and the web tools for deep-research):
   change its signature from `{ cwd }` to `{ cwd, manager, webTools }` and pass them from
   `extensions/workflow.ts` (the manager already exists there).
2. In each handler, replace `await runWorkflow(...)` with
   `manager.startInBackground(script, args, { externalSignal, agentTimeoutMs })` and return
   immediately after a "started" notify. Deliver the report through the manager's `complete`
   event (already wired) instead of the inline `pi.sendMessage`.
3. **Thread the tools.** deep-research needs web tools inside subagents. The manager builds its
   `WorkflowAgent` from constructor options, so add a per-run `tools`/`toolFactory` override to
   `ExecOptions` → `runWorkflow`, or construct the deep-research runs with a manager configured
   with web tools. (Today `startInBackground` can't inject per-run tools — small addition.)
4. **Report delivery formatting.** `installResultDelivery`'s `summarizeResult` looks for
   `verdict`/`report`/`summary`. code-review returns `{ report }` ✓, but multi-perspective
   returns `{ synthesis }` — add `synthesis` to the summary keys so it isn't JSON-dumped.

**Minimal interim mitigation** (if you don't want to touch wiring immediately): in each handler,
don't `await` the workflow — kick it off and return, delivering via `pi.sendMessage` on
completion, and pass a `signal` from an `AbortController` you register with an Esc/stop handler,
plus a sane `agentTimeoutMs`. This unblocks the loop and restores cancel/timeout, but you lose
the task panel / `/workflows` integration that the manager route gives you for free.

**Regression test:** submit `/code-review`, then assert a second command/keystroke is processed
while the run is in flight (i.e. `session.prompt` for `/code-review` resolves before the run
finishes). A fake manager whose run never settles should still leave the TUI responsive.

> This fix is also improvement-plan item **P0** below — restoring "session stays responsive"
> is the single biggest step toward Claude Code parity.

---

## 2. Improvement plan (prioritized)

Each item is tagged with its closest analog in Claude Code (CC) and/or OMA.

### P0 — Bundled commands run in the background (CC: "session stays responsive")
The fix in §1. Unify `/code-review`, `/deep-research`, `/adversarial-review`,
`/multi-perspective`, `/codebase-audit` onto `manager.startInBackground`. This is both the
bug fix and the largest fidelity gain: today only the `workflow` tool matches CC's background
model; the commands violate it outright. Deliverable: one shared execution path for every
workflow entry point (tool + commands), with progress in the task panel and cancel via
`/workflows stop`.

### P1 — Plan preview + approval gate (CC: shows the plan; OMA: `planOnly`/`runFromPlan`)
Before a long fan-out runs, surface **what it will do**: the generated script, declared
`meta.phases`, and the projected agent count / tier mix. Let the user approve, edit, or cancel.
OMA formalizes this as `planOnly` → `createPlanArtifact` → `runFromPlan` (freeze the DAG, replay
without re-invoking the coordinator). You already have the pieces: `parseWorkflowScript` yields
`meta` cheaply, and `checkpoint()` is a journaled approval gate. Add a `preview`/`--plan` mode to
the `workflow` tool and the commands that prints the plan and gates on `checkpoint()` before
`startInBackground`. Payoff: inspectability + a "replay this exact run" path that resume already
half-implements.

### P1 — Hard output caps so results never touch parent context (CC's core advantage; design Rule 5; OMA context mgmt)
CC's whole point is keeping intermediate output **out of the conversation**. The tool path mostly
does this (results in variables; delivered summary truncated via `deliveredResultMaxChars`), but:
- Per-agent `result` is journaled **in full** and every agent's compacted `history` is kept in the
  snapshot — fine for disk, but there's no `MAX_OUTPUT_BYTES` cap (oh-my-pi uses 500 KB) before a
  result enters the journal/snapshot. A pathological agent can bloat run JSON and previews.
- Add a per-agent output cap: truncate the result that enters the journal/snapshot, write the full
  text to the run's sidecar file, and keep the `↳ Full result: <path>` pointer you already emit.
Deliverable: `maxAgentOutputBytes` (default 500 KB) enforced in `onAgentEnd`/journal, full output
on disk.

### P1 — Provider-aware rate limiting + backoff (design SCALE-01)
At "hundreds of agents" the real limiter is API rate. Today you have a concurrency cap (16) and
`agentRetries`, and you detect `PROVIDER_USAGE_LIMIT` (→ pause), but there's no token-bucket or
exponential-backoff-with-jitter on 429s. Add: (a) per-provider token bucket in the limiter,
(b) exponential backoff + jitter for recoverable provider failures before consuming a retry,
(c) optional model-pool spread. This is what lets big fan-outs actually finish instead of
face-planting on the second wave.

### P2 — "Converge" as a first-class pattern (CC: "iterate until answers converge")
You already ship `verify()`, `judgePanel()`, `loopUntilDry()`, `gate()`, `retry()`. CC frames the
loop as *finder → refute → iterate until stable*. Package that as one helper (e.g.
`converge({ find, refute, stop })`) so generated scripts reach for it directly, and mention it in
`promptGuidelines` so the model writes convergent workflows by default rather than single-pass
fan-outs.

### P2 — USD budget gate + richer live dashboard (design §8; OMA observability)
- You track cost per run but gate on **tokens** (`tokenBudget`, phase budgets). Add a USD cap
  (`budgetUSD`, design default $10) that aborts when cumulative cost crosses it — cost is already
  summed in `shared.tokenUsage.cost`.
- The task panel + `/workflows` navigator are solid post-perf-work. Close the gap to the design's
  dashboard: per-phase DAG view with dependency/ETA and an "active agents" pane. The detailed
  panel already has phase rows + tok/s; extend it rather than rebuild.

### P2 — Agent roles as reusable definitions (design role system; oh-my-pi AgentDefinition)
You have `agentType` (`.pi/agents/*.md`) binding tools+model+prompt — the design's role system,
already implemented. Ship the design's canonical roles (planner, code-reviewer, validator,
devil's-advocate, librarian) as **bundled agentTypes** so scripts can say
`agent(task, { agentType: 'code-reviewer' })` instead of re-inlining a giant prompt (as
`code-review.ts` does today). Turns the built-ins into thin compositions over named roles.

### P3 — Worktree-per-executor for parallel writes (design ARCH-02; oh-my-pi)
`isolation: "worktree"` exists for conflict-free parallel edits. Make it the default for any agent
that can write in a fan-out, and add the merge/patch-collection step so parallel executors don't
clobber shared files — the design's ARCH-02 concern, already 80% built.

### Explicitly *not* recommended
Don't resurrect the design docs' role/strategy orchestrator or the two-process SDK subprocess
model (ARCH-01 Path C). The code-mode engine you shipped is closer to CC, simpler, and already
solves the problems those paths were working around. The plan above extends it, not replaces it.

---

## 3. Suggested sequence

1. **P0 freeze fix** — unblock the product; restores CC's core responsiveness property.
2. **P1 output caps** — cheap, protects context/disk, guards the fan-out you're about to make easier to launch.
3. **P1 plan preview** — inspectability + replay; reuses `parseWorkflowScript` + `checkpoint()`.
4. **P1 rate limiting** — required before encouraging bigger fan-outs.
5. **P2 converge / USD budget / roles**, then **P3 worktree defaults.**

P0 + P1-output-caps together are a small, high-leverage change set: they make every workflow
entry point background-safe and context-safe — the two properties that define Claude Code's
dynamic workflows.

Sources: [open-multi-agent](https://github.com/open-multi-agent/open-multi-agent),
[Introducing dynamic workflows in Claude Code](https://claude.com/blog/introducing-dynamic-workflows-in-claude-code),
[Claude Code workflows docs](https://code.claude.com/docs/en/workflows).
