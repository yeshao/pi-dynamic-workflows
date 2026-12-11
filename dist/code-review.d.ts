/**
 * Multi-angle parallel code review workflow — enhanced with OCR-style
 * structured findings (category + severity) and per-file rule targeting.
 *
 * Architecture (mirrors OpenCodeReview's deterministic × agent hybrid):
 *   1. File selection  — deterministic: parse diff → filter → group by rule.
 *   2. Rule resolution — deterministic: match each file to its review rule
 *      (4-layer priority chain: explicit > project > user > system).
 *   3. Review          — agent: per-group finder agents review their files
 *      with the matched rule as the checklist.
 *   4. Verify          — agent: each finding gets a 3-way verdict
 *      (CONFIRMED / PLAUSIBLE / REFUTED) with structured reasoning.
 *   5. Report          — deterministic rank + agent synthesis.
 */
/** Max diff characters fed to a single finder agent. */
export declare const MAX_DIFF_CHARS = 200000;
/** Max diff characters per *file* when bundling many files into one review. */
export declare const MAX_FILE_DIFF_CHARS = 50000;
/** OCR-style finding categories. */
export declare const FINDING_CATEGORIES: readonly ["bug", "security", "performance", "maintainability", "test", "style", "documentation", "other"];
export type FindingCategory = (typeof FINDING_CATEGORIES)[number];
/** OCR-style severity levels. */
export declare const FINDING_SEVERITIES: readonly ["critical", "high", "medium", "low"];
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];
/**
 * Generate a code-review workflow script.
 *
 * Expected `args` shape (prepared by the command handler):
 *   {
 *     fileGroups: Array<{
 *       files: string[],            // file paths in this group
 *       instruction: string,        // resolved review rule
 *       layer: string,              // which rule layer matched
 *       perFileDiffs: Record<string, string>,  // path → diff text
 *     }>,
 *     diffSource: string,           // human-readable diff origin
 *   }
 *
 * The command handler does the deterministic work (diff parsing, file
 * filtering, rule resolution) and passes structured groups in. The workflow
 * script focuses on the agent work: review → verify → report.
 */
export declare function generateCodeReviewWorkflow(): string;
