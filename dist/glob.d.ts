/**
 * Glob matching — converts a pattern to a RegExp. Supports `**` (cross-segment),
 * `*` (single-segment), `{a,b}` brace expansion, `?` single char. Case-insensitive.
 */
export declare function globToRegExp(pattern: string): RegExp;
/** Returns true if `filePath` matches the glob `pattern`. */
export declare function matchGlob(filePath: string, pattern: string): boolean;
