/**
 * Per-file diff parser — splits a unified diff into per-file chunks.
 * Lightweight: handles the standard `diff --git a/... b/...` / `--- a/...` /
 * `+++ b/...` / `@@` hunk headers. Output is a map of file path → its diff
 * text (including the headers so it's itself a valid diff).
 */
export interface FileDiff {
    path: string;
    diff: string;
    status: "added" | "modified" | "deleted" | "renamed";
    insertions: number;
    deletions: number;
}
/**
 * Parse a full unified diff into per-file FileDiff chunks.
 * Binary files and "new file"/"deleted file" mode lines are handled.
 * Files with only mode/whitespace changes still appear but with 0 insertions
 * + 0 deletions.
 */
export declare function parsePerFileDiffs(fullDiff: string): FileDiff[];
/**
 * Default exclude patterns mirroring OCR's built-in exclusions: test files,
 * generated output, vendored deps. A file matching any pattern is skipped.
 */
export declare const DEFAULT_EXCLUDE_PATTERNS: string[];
/** Returns true when `filePath` matches at least one default-exclude pattern. */
export declare function isDefaultExcluded(filePath: string): boolean;
/**
 * Filter a list of FileDiffs to the reviewable set: drop excluded paths and
 * files with no textual change (insertions == deletions == 0). Preserves order.
 */
export declare function filterReviewableFiles(files: FileDiff[]): FileDiff[];
