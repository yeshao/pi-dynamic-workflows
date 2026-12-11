/**
 * Glob matching — converts a pattern to a RegExp. Supports `**` (cross-segment),
 * `*` (single-segment), `{a,b}` brace expansion, `?` single char. Case-insensitive.
 */
export function globToRegExp(pattern) {
    let re = "^";
    let i = 0;
    const len = pattern.length;
    while (i < len) {
        const ch = pattern[i];
        if (ch === "*") {
            if (pattern[i + 1] === "*") {
                if (pattern[i + 2] === "/") {
                    // **/ matches zero or more leading directory segments.
                    i += 3;
                    re += "(?:.+?/)*";
                }
                else {
                    // ** at end of pattern (or ** not followed by /) matches
                    // any remaining path including the final file segment.
                    i += 2;
                    re += ".*";
                }
            }
            else {
                // * matches within a single segment
                re += "[^/]*";
                i++;
            }
        }
        else if (ch === "?") {
            re += "[^/]";
            i++;
        }
        else if (ch === "{") {
            // Brace expansion: {a,b,c}
            const end = pattern.indexOf("}", i);
            if (end === -1) {
                re += "\\{";
                i++;
            }
            else {
                const options = pattern.slice(i + 1, end).split(",");
                re +=
                    "(?:" +
                        options
                            .map((o) => globToRegExp(o.trim())
                            .source.replace(/^\^/, "")
                            .replace(/\$$/, ""))
                            .join("|") +
                        ")";
                i = end + 1;
            }
        }
        else if (".-[]()+^$|\\".includes(ch)) {
            re += `\\${ch}`;
            i++;
        }
        else if (ch === "/") {
            re += "/";
            i++;
        }
        else {
            re += ch;
            i++;
        }
    }
    re += "$";
    return new RegExp(re, "i");
}
/** Returns true if `filePath` matches the glob `pattern`. */
export function matchGlob(filePath, pattern) {
    return globToRegExp(pattern).test(filePath);
}
