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
/** A single review rule: glob path + instruction, optionally merged with system. */
export interface ReviewRule {
    /** Glob pattern (supports `**`, `*`, `{a,b}` brace expansion, case-insensitive). */
    path: string;
    /** The instruction this rule's matched reviewer receives. */
    rule: string;
    /** When true, append the matched built-in system rule instead of replacing it. */
    merge_system_rule?: boolean;
}
/** A rule file's shape (layers 1–3 on disk). */
export interface ReviewRuleFile {
    rules: ReviewRule[];
}
/** A resolved rule: the instruction + which layer it came from. */
export interface ResolvedRule {
    instruction: string;
    layer: "explicit" | "project" | "user" | "system";
    /** True when this rule was composed from a user rule + merged system rule. */
    merged?: boolean;
}
/**
 * Resolve the review instruction for a single file path.
 *
 * Walks the four-layer chain. The highest layer that has any rules at all is
 * the "active layer" — its first matching rule wins. If no rule in the active
 * layer matches, we fall through to the system rules (layer 4). When a user/
 * project rule sets `merge_system_rule: true` and a system rule also matches,
 * the two instructions are concatenated.
 */
export interface ResolveRuleOptions {
    /** Pre-loaded project rule file (avoids re-reading from disk per call). */
    projectRules?: ReviewRuleFile | null;
    /** Pre-loaded user rule file (avoids re-reading from disk per call). */
    userRules?: ReviewRuleFile | null;
}
export declare function resolveRuleForFile(filePath: string, explicitRules?: ReviewRuleFile, cwd?: string, opts?: ResolveRuleOptions): ResolvedRule;
/**
 * Resolve rules for many files at once. Returns a map of file → resolved rule.
 * Files sharing the same instruction are grouped together (mirrors OCR's
 * "grouped by rule content" output) so a reviewer can batch them.
 */
export declare function resolveRulesForFiles(files: string[], explicitRules?: ReviewRuleFile, cwd?: string, opts?: ResolveRuleOptions): Map<string, ResolvedRule>;
/**
 * Group files by their resolved instruction. Returns groups of files that
 * share the same review instruction, so a single reviewer can cover them all.
 */
export declare function groupFilesByRule(files: string[], explicitRules?: ReviewRuleFile, cwd?: string, opts?: ResolveRuleOptions): Array<{
    instruction: string;
    files: string[];
    layer: ResolvedRule["layer"];
}>;
/** Serialize a ResolvedRule to a compact string for embedding in a workflow script. */
export declare function serializeResolvedRule(rule: ResolvedRule): string;
