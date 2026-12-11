/**
 * Per-file diff parser — splits a unified diff into per-file chunks.
 * Lightweight: handles the standard `diff --git a/... b/...` / `--- a/...` /
 * `+++ b/...` / `@@` hunk headers. Output is a map of file path → its diff
 * text (including the headers so it's itself a valid diff).
 */
import { globToRegExp } from "./glob.js";
const DIFF_HEADER_RE = /^diff --git a\/(.*) b\/(.*)$/;
const PLUS_RE = /^\+[^+]/;
const MINUS_RE = /^-[^-]/;
/**
 * Parse a full unified diff into per-file FileDiff chunks.
 * Binary files and "new file"/"deleted file" mode lines are handled.
 * Files with only mode/whitespace changes still appear but with 0 insertions
 * + 0 deletions.
 */
export function parsePerFileDiffs(fullDiff) {
    const files = [];
    const lines = fullDiff.split("\n");
    let i = 0;
    while (i < lines.length) {
        const headerMatch = lines[i]?.match(DIFF_HEADER_RE);
        if (!headerMatch) {
            i++;
            continue;
        }
        const oldPath = headerMatch[1];
        const newPath = headerMatch[2];
        const startLine = i;
        i++;
        // Scan until the next diff --git header or EOF.
        let insertions = 0;
        let deletions = 0;
        let status = "modified";
        while (i < lines.length) {
            const line = lines[i];
            if (line.startsWith("diff --git"))
                break;
            if (line.startsWith("new file mode"))
                status = "added";
            else if (line.startsWith("deleted file mode"))
                status = "deleted";
            else if (line.startsWith("rename from") || line.startsWith("rename to"))
                status = "renamed";
            else if (line.startsWith("similarity index"))
                status = "renamed";
            // Count additions/deletions in hunks (skip ---/+++ header lines).
            if (PLUS_RE.test(line))
                insertions++;
            else if (MINUS_RE.test(line))
                deletions++;
            i++;
        }
        files.push({
            path: newPath || oldPath,
            diff: lines.slice(startLine, i).join("\n"),
            status,
            insertions,
            deletions,
        });
    }
    return files;
}
/**
 * Default exclude patterns mirroring OCR's built-in exclusions: test files,
 * generated output, vendored deps. A file matching any pattern is skipped.
 */
export const DEFAULT_EXCLUDE_PATTERNS = [
    "**/*_test.go",
    "**/*Test.java",
    "**/*Tests.java",
    "**/*_test.rs",
    "**/*.test.{js,jsx,ts,tsx}",
    "**/*.spec.{js,jsx,ts,tsx}",
    "**/__tests__/**",
    "**/src/test/java/**/*.java",
    "**/src/test/**/*.kt",
    "**/test/**/*_test.py",
    "**/tests/**/*_test.py",
    "**/*_test.py",
    "**/*_spec.rb",
    "**/spec/**/*_spec.rb",
    "**/oh_modules/**",
    "**/vendor/**",
    "**/node_modules/**",
    "**/dist/**",
    "**/build/**",
    "**/*.min.{js,css}",
    "**/*.lock",
    "**/*.generated.*",
    "**/*.pb.{go,ts,js,py,java,cs}",
    "**/*.pb.go",
    "**/*.gen.{ts,js,go}",
];
const DEFAULT_EXCLUDE_RE = DEFAULT_EXCLUDE_PATTERNS.map(globToRegExp);
/** Returns true when `filePath` matches at least one default-exclude pattern. */
export function isDefaultExcluded(filePath) {
    return DEFAULT_EXCLUDE_RE.some((re) => re.test(filePath));
}
/**
 * Filter a list of FileDiffs to the reviewable set: drop excluded paths and
 * files with no textual change (insertions == deletions == 0). Preserves order.
 */
export function filterReviewableFiles(files) {
    return files.filter((f) => {
        if (isDefaultExcluded(f.path))
            return false;
        if (f.insertions === 0 && f.deletions === 0 && f.status === "modified")
            return false;
        return true;
    });
}
