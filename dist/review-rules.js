/**
 * Review rules engine — inspired by OpenCodeReview's four-layer priority chain.
 *
 * Rules let project/user authors tailor review focus per file path. A rule
 * matches a file by glob and supplies the instruction its reviewer agent
 * receives. Layers (highest → lowest):
 *   1. Explicit rule object passed at runtime (from `--rule` / API)
 *   2. Project config   <cwd>/.pi/review-rules.json
 *   3. User config      ~/.pi/review-rules.json
 *   4. Built-in system rules (this module)
 *
 * Within a layer, the first matching rule wins. A layer is taken as a whole —
 * patterns are never merged across layers. The highest layer that has *any*
 * rules defined is the active layer and replaces all lower layers: if none of
 * its rules match, resolution falls through to the built-in system rules
 * (layer 4), not to a lower user-configured layer. The one exception is
 * `merge_system_rule: true`, which appends the matched system rule to the
 * user/project rule rather than replacing it.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { matchGlob } from "./glob.js";
// ---------------------------------------------------------------------------
// Built-in system rules — the fallback layer. These are intentionally broad;
// project/user rules sharpen focus for their code's actual risk areas.
// ---------------------------------------------------------------------------
const SYSTEM_RULES = [
    {
        path: "**/*.{js,jsx,ts,tsx}",
        rule: "Check for: null/undefined dereferences, missing error handling around async calls, incorrect hook usage (React), memory leaks from missing cleanup, XSS via dangerouslySetInnerHTML or unsanitized input.",
    },
    {
        path: "**/*.{go}",
        rule: "Check for: unchecked errors, goroutine leaks, nil interface panics, resource leaks (unclosed bodies/conns), race conditions on shared state.",
    },
    {
        path: "**/*.{py}",
        rule: "Check for: missing exception handling, mutable default arguments, resource leaks (unclosed files/conns), injection risks (SQL/os command), incorrect `__eq__` without `__hash__`.",
    },
    {
        path: "**/*.{java,kt}",
        rule: "Check for: null-pointer dereferences, resource leaks (unclosed streams/conns), missing `equals`/`hashCode` parity, concurrency hazards, swallowed exceptions.",
    },
    {
        path: "**/*.{rs}",
        rule: "Check for: `unwrap()` on None/Err, lifetime/borrow issues, unsafe blocks without justification, resource leaks, integer overflow in release builds.",
    },
    {
        path: "**/*.{c,cpp,h,hpp}",
        rule: "Check for: buffer overflows, use-after-free, double-free, missing null-terminator checks, integer overflow, resource leaks (unfreed memory/file handles).",
    },
    {
        path: "**/mapper*.xml",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: ${} is intentional SQL syntax, not a template placeholder
        rule: "Check SQL for injection risks (use #{} not ${}), parameter type errors, missing closing tags, and correctness of dynamic WHERE/IF clauses.",
    },
    {
        path: "**/*.{yml,yaml}",
        rule: "Check for: invalid indentation, duplicate keys, unsafe deserialization settings, overly permissive permissions, and secrets committed in plaintext.",
    },
    {
        path: "**/Dockerfile*",
        rule: "Check for: running as root, unnecessary build secrets in layers, missing .dockerignore, unpinned base image tags, and excessive layer count.",
    },
    {
        path: "**/*.{sql}",
        rule: "Check for: missing WHERE clause on UPDATE/DELETE, unparameterized queries, missing indexes on filter columns, and transaction boundaries.",
    },
    {
        path: "**/*",
        rule: "Check for: logic errors, security vulnerabilities, performance issues, missing error handling, and code that duplicates existing functionality.",
    },
];
// ---------------------------------------------------------------------------
// Layer loading
// ---------------------------------------------------------------------------
function loadRuleFile(path) {
    try {
        const raw = readFileSync(path, "utf8");
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.rules))
            return null;
        return parsed;
    }
    catch {
        return null;
    }
}
function getProjectRuleFile(cwd) {
    return loadRuleFile(resolve(cwd, ".pi/review-rules.json"));
}
function getUserRuleFile() {
    return loadRuleFile(resolve(homedir(), ".pi/review-rules.json"));
}
export function resolveRuleForFile(filePath, explicitRules, cwd, opts) {
    const projectRules = opts?.projectRules ?? (cwd ? getProjectRuleFile(cwd) : null);
    const userRules = opts?.userRules ?? getUserRuleFile();
    // Find the highest layer that has any rules defined. That layer is the
    // "active layer" — its first matching rule wins. Lower layers are ignored
    // entirely (a layer replaces, it does not cascade). If the active layer
    // has no matching rule, we fall through to the built-in system rules.
    const layers = [
        { name: "explicit", file: explicitRules ?? null },
        { name: "project", file: projectRules },
        { name: "user", file: userRules },
    ];
    for (const layer of layers) {
        if (!layer.file || layer.file.rules.length === 0)
            continue;
        // This is the highest layer with rules — stop here whether it matches or not.
        const match = layer.file.rules.find((r) => matchGlob(filePath, r.path));
        if (match) {
            if (match.merge_system_rule) {
                const systemMatch = SYSTEM_RULES.find((r) => matchGlob(filePath, r.path));
                if (systemMatch) {
                    return {
                        instruction: `${match.rule}\n\n${systemMatch.rule}`,
                        layer: layer.name,
                        merged: true,
                    };
                }
            }
            return { instruction: match.rule, layer: layer.name };
        }
        // Active layer has rules but none match this file — fall through to
        // system rules. Do NOT continue to lower layers.
        break;
    }
    // No user layer matched — use system rules.
    const systemMatch = SYSTEM_RULES.find((r) => matchGlob(filePath, r.path));
    return {
        instruction: systemMatch?.rule ?? SYSTEM_RULES[SYSTEM_RULES.length - 1].rule,
        layer: "system",
    };
}
/**
 * Resolve rules for many files at once. Returns a map of file → resolved rule.
 * Files sharing the same instruction are grouped together (mirrors OCR's
 * "grouped by rule content" output) so a reviewer can batch them.
 */
export function resolveRulesForFiles(files, explicitRules, cwd, opts) {
    // Load each on-disk layer once, not once per file. Without this, a diff
    // with N files triggers 2N readFileSync + JSON.parse calls.
    const projectRules = opts?.projectRules ?? (cwd ? getProjectRuleFile(cwd) : null);
    const userRules = opts?.userRules ?? getUserRuleFile();
    const map = new Map();
    for (const file of files) {
        map.set(file, resolveRuleForFile(file, explicitRules, cwd, { projectRules, userRules }));
    }
    return map;
}
/**
 * Group files by their resolved instruction. Returns groups of files that
 * share the same review instruction, so a single reviewer can cover them all.
 */
export function groupFilesByRule(files, explicitRules, cwd, opts) {
    const resolved = resolveRulesForFiles(files, explicitRules, cwd, opts);
    const groups = new Map();
    for (const [file, rule] of resolved) {
        const existing = groups.get(rule.instruction);
        if (existing) {
            existing.files.push(file);
        }
        else {
            groups.set(rule.instruction, {
                instruction: rule.instruction,
                files: [file],
                layer: rule.layer,
            });
        }
    }
    return [...groups.values()];
}
/** Serialize a ResolvedRule to a compact string for embedding in a workflow script. */
export function serializeResolvedRule(rule) {
    return `[${rule.layer}${rule.merged ? "+system" : ""}] ${rule.instruction}`;
}
