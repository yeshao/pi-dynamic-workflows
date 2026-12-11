/**
 * Bundled workflow commands: `/deep-research`, `/adversarial-review`,
 * `/multi-perspective`, `/code-review`, and `/codebase-audit`.
 * They run a generated workflow script in the background and deliver the
 * final report back into the conversation when done — without blocking the
 * TUI while the workflow runs.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createCodingTools, } from "@earendil-works/pi-coding-agent";
import { generateAdversarialReviewWorkflow, generateMultiPerspectiveWorkflow, } from "./adversarial-review.js";
import { generateCodeReviewWorkflow } from "./code-review.js";
import { generateCodebaseAuditWorkflow, generateDeepResearchWorkflow, } from "./deep-research.js";
import { filterReviewableFiles, parsePerFileDiffs } from "./diff-parser.js";
import { resolveRulesForFiles } from "./review-rules.js";
import { createWebTools } from "./web-tools.js";
const execFileAsync = promisify(execFile);
/**
 * Cap on the diff-source exec's stdout+stderr buffer. Node's default (1 MB)
 * throws on anything but a small diff — `gh pr diff` on a sizeable PR routinely
 * exceeds it. 64 MB comfortably covers any realistic diff while still bounding
 * worst-case memory; the prompt-side cap (code-review.ts's MAX_DIFF_CHARS) is
 * what actually protects the review from a huge diff, not this buffer.
 */
const DIFF_EXEC_MAX_BUFFER = 64 * 1024 * 1024;
function alreadyRegistered(pi, name) {
    try {
        return (pi.getCommands?.() ?? []).some((c) => c.name === name);
    }
    catch {
        return false;
    }
}
/** Split a command argument string into tokens, respecting single/double quotes. */
function tokenizeArgs(input) {
    const tokens = [];
    for (const m of input.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
        tokens.push(m[1] ?? m[2] ?? m[3] ?? "");
    }
    return tokens;
}
export function registerBuiltinWorkflows(pi, opts) {
    const { cwd, manager } = opts;
    // Background-run result delivery (the "complete" event) is already handled
    // by installResultDelivery in extensions/workflow.ts — it sends the result
    // back into the conversation with { triggerTurn: true, deliverAs: "followUp" }.
    // The live progress panel and /workflows navigator are wired to the same manager.
    // So here we just start the run in the background and return immediately: the
    // command handler resolves at once instead of blocking until all agents finish.
    if (!alreadyRegistered(pi, "deep-research")) {
        pi.registerCommand("deep-research", {
            description: "Research a question across the web with cross-checked sources",
            async handler(args, ctx) {
                const question = args.trim();
                if (!question)
                    return ctx.ui.notify("Usage: /deep-research <question>", "warning");
                let runId;
                try {
                    ({ runId } = manager.startInBackground(generateDeepResearchWorkflow(), { question }, {
                        // Research agents need real web access on top of the coding tools.
                        tools: [...createCodingTools(cwd), ...createWebTools()],
                        onPhase: (title) => ctx.ui.setStatus("deep-research", `research: ${title}`),
                    }));
                }
                catch (err) {
                    return ctx.ui.notify(`Failed to start /deep-research: ${err instanceof Error ? err.message : String(err)}`, "error");
                }
                ctx.ui.notify(`Researching "${question.slice(0, 40)}" (run ${runId}). Result will appear when done.`, "info");
            },
        });
    }
    if (!alreadyRegistered(pi, "adversarial-review")) {
        pi.registerCommand("adversarial-review", {
            description: "Investigate a task, then cross-check each finding with skeptical reviewers",
            async handler(args, ctx) {
                const task = args.trim();
                if (!task)
                    return ctx.ui.notify("Usage: /adversarial-review <task or question>", "warning");
                let runId;
                try {
                    ({ runId } = manager.startInBackground(generateAdversarialReviewWorkflow(), { task }, {
                        tools: createCodingTools(cwd),
                        onPhase: (title) => ctx.ui.setStatus("adversarial-review", `review: ${title}`),
                    }));
                }
                catch (err) {
                    return ctx.ui.notify(`Failed to start /adversarial-review: ${err instanceof Error ? err.message : String(err)}`, "error");
                }
                ctx.ui.notify(`Reviewing (run ${runId}). Result will appear when done.`, "info");
            },
        });
    }
    if (!alreadyRegistered(pi, "code-review")) {
        pi.registerCommand("code-review", {
            description: "Structured multi-angle code review with per-file rule targeting, verified findings (category + severity), and ranked report",
            async handler(args, ctx) {
                const input = args.trim();
                let diffSource = "git diff HEAD";
                let diff = "";
                try {
                    if (!input) {
                        // No-arg: working-tree changes first. If the tree is clean, fall
                        // back to unpushed commits — `git diff HEAD` is empty when everything
                        // is already committed but not yet pushed, so the user would otherwise
                        // get a spurious "no diff" warning. Candidates are tried in order and
                        // the first non-empty result wins.
                        const diffCandidates = [
                            ["diff", "HEAD"],
                            ["diff", "@{u}..HEAD"],
                            ["diff", "origin/main..HEAD"],
                        ];
                        diff = "";
                        diffSource = "git diff HEAD";
                        for (const candidateArgs of diffCandidates) {
                            try {
                                const { stdout } = await execFileAsync("git", candidateArgs, {
                                    cwd,
                                    maxBuffer: DIFF_EXEC_MAX_BUFFER,
                                });
                                if (stdout.trim()) {
                                    diff = stdout;
                                    diffSource = `git ${candidateArgs.join(" ")}`;
                                    break;
                                }
                            }
                            catch (candidateErr) {
                                // A candidate can fail for benign reasons — `@{u}` resolves
                                // nothing with no upstream, `origin/main` may not exist locally,
                                // etc. Re-throw only a genuine buffer overflow so the outer catch
                                // can report it with the right message; otherwise try the next.
                                const code = candidateErr
                                    ?.code;
                                if (code === "ERR_CHILD_PROCESS_STDOUT_MAXBUFFER")
                                    throw candidateErr;
                            }
                        }
                    }
                    else if (/^\d+$/.test(input)) {
                        // PR number — fetch the GitHub PR diff.
                        diffSource = `gh pr diff ${input}`;
                        const { stdout } = await execFileAsync("gh", ["pr", "diff", input], {
                            cwd,
                            maxBuffer: DIFF_EXEC_MAX_BUFFER,
                        });
                        diff = stdout;
                    }
                    else if (input.includes("..")) {
                        // Explicit range, e.g. "main..feature".
                        diffSource = `git diff ${input}`;
                        const { stdout } = await execFileAsync("git", ["diff", input], {
                            cwd,
                            maxBuffer: DIFF_EXEC_MAX_BUFFER,
                        });
                        diff = stdout;
                    }
                    else {
                        // Path-limited: review only the named files/dirs.
                        diffSource = `git diff HEAD -- ${input}`;
                        const { stdout } = await execFileAsync("git", ["diff", "HEAD", "--", input], {
                            cwd,
                            maxBuffer: DIFF_EXEC_MAX_BUFFER,
                        });
                        diff = stdout;
                    }
                    // execFile (not exec/shell) + array args: input can't break out into a
                    // shell command. maxBuffer raised well past Node's 1MB default so a
                    // large `gh pr diff` doesn't throw ERR_CHILD_PROCESS_STDOUT_MAXBUFFER.
                    if (!diff.trim()) {
                        return ctx.ui.notify(`No diff output from: ${diffSource}`, "warning");
                    }
                }
                catch (err) {
                    const code = err?.code;
                    if (code === "ERR_CHILD_PROCESS_STDOUT_MAXBUFFER") {
                        return ctx.ui.notify(`Diff from ${diffSource} exceeds the ${Math.floor(DIFF_EXEC_MAX_BUFFER / (1024 * 1024))}MB capture limit — ` +
                            `narrow the target (e.g. a specific file or path) and try again.`, "error");
                    }
                    return ctx.ui.notify(`Failed to get diff (${diffSource}): ${err instanceof Error ? err.message : err}`, "error");
                }
                // ── Per-file diff parsing + rule resolution (deterministic) ─────────
                // Inspired by OCR's deterministic engineering layer: parse the diff into
                // per-file chunks, filter out untestable files, resolve the review rule
                // for each file (4-layer priority chain), and group files sharing the
                // same rule so a single reviewer covers them with a focused checklist.
                const allFiles = parsePerFileDiffs(diff);
                const reviewable = filterReviewableFiles(allFiles);
                if (reviewable.length === 0) {
                    return ctx.ui.notify(`No reviewable files in diff from ${diffSource} (after filtering tests/generated/vendor).`, "warning");
                }
                // Resolve rules per file and group files by their matched instruction.
                const resolvedMap = resolveRulesForFiles(reviewable.map((f) => f.path), undefined, cwd);
                const groups = new Map();
                for (const fileDiff of reviewable) {
                    const resolved = resolvedMap.get(fileDiff.path);
                    if (!resolved)
                        continue;
                    const key = resolved.instruction;
                    const existing = groups.get(key);
                    if (existing) {
                        existing.files.push(fileDiff.path);
                        existing.perFileDiffs[fileDiff.path] = fileDiff.diff;
                    }
                    else {
                        groups.set(key, {
                            instruction: resolved.instruction,
                            layer: resolved.layer,
                            files: [fileDiff.path],
                            perFileDiffs: { [fileDiff.path]: fileDiff.diff },
                        });
                    }
                }
                const fileGroups = [...groups.values()];
                ctx.ui.notify(`Reviewing ${reviewable.length} file${reviewable.length === 1 ? "" : "s"} ` +
                    `in ${fileGroups.length} rule-group${fileGroups.length === 1 ? "" : "s"} ` +
                    `(from ${diffSource}).`, "info");
                // ── Start the workflow in the background ────────────────────────────
                let runId;
                try {
                    ({ runId } = manager.startInBackground(generateCodeReviewWorkflow(), { fileGroups, diffSource }, {
                        tools: createCodingTools(cwd),
                        onPhase: (title) => ctx.ui.setStatus("code-review", `review: ${title}`),
                    }));
                }
                catch (err) {
                    return ctx.ui.notify(`Failed to start /code-review: ${err instanceof Error ? err.message : String(err)}`, "error");
                }
                ctx.ui.notify(`Code review started (run ${runId}). ${fileGroups.length} parallel reviewer${fileGroups.length === 1 ? "" : "s"} — result will appear when done.`, "info");
            },
        });
    }
    if (!alreadyRegistered(pi, "multi-perspective")) {
        pi.registerCommand("multi-perspective", {
            description: "Analyze a topic from several independent perspectives in parallel, then synthesize",
            async handler(args, ctx) {
                const [topic, ...rest] = tokenizeArgs(args);
                if (!topic) {
                    return ctx.ui.notify('Usage: /multi-perspective "<topic>" [perspective1] [perspective2] …', "warning");
                }
                // Fall back to a broadly-useful default set when fewer than two are given.
                const perspectives = rest.length >= 2
                    ? rest
                    : [
                        "technical",
                        "product",
                        "security",
                        "user experience",
                        "maintainability",
                    ];
                let runId;
                try {
                    ({ runId } = manager.startInBackground(generateMultiPerspectiveWorkflow(topic, perspectives), undefined, {
                        tools: createCodingTools(cwd),
                        onPhase: (title) => ctx.ui.setStatus("multi-perspective", `perspectives: ${title}`),
                    }));
                }
                catch (err) {
                    return ctx.ui.notify(`Failed to start /multi-perspective: ${err instanceof Error ? err.message : String(err)}`, "error");
                }
                ctx.ui.notify(`Analyzing "${topic}" from ${perspectives.length} perspectives (run ${runId}). Result will appear when done.`, "info");
            },
        });
    }
    if (!alreadyRegistered(pi, "codebase-audit")) {
        pi.registerCommand("codebase-audit", {
            description: "Run parallel checks against a codebase scope, then cross-validate and report",
            async handler(args, ctx) {
                const [scope, ...checks] = tokenizeArgs(args);
                if (!scope || checks.length === 0) {
                    return ctx.ui.notify('Usage: /codebase-audit <scope> "<check1>" ["<check2>" …]', "warning");
                }
                let runId;
                try {
                    ({ runId } = manager.startInBackground(generateCodebaseAuditWorkflow(scope, checks), undefined, {
                        tools: createCodingTools(cwd),
                        onPhase: (title) => ctx.ui.setStatus("codebase-audit", `audit: ${title}`),
                    }));
                }
                catch (err) {
                    return ctx.ui.notify(`Failed to start /codebase-audit: ${err instanceof Error ? err.message : String(err)}`, "error");
                }
                ctx.ui.notify(`Auditing ${scope} across ${checks.length} checks (run ${runId}). Result will appear when done.`, "info");
            },
        });
    }
}
