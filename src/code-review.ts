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
export const MAX_DIFF_CHARS = 200_000;

/** Max diff characters per *file* when bundling many files into one review. */
export const MAX_FILE_DIFF_CHARS = 50_000;

/** OCR-style finding categories. */
export const FINDING_CATEGORIES = [
	"bug",
	"security",
	"performance",
	"maintainability",
	"test",
	"style",
	"documentation",
	"other",
] as const;
export type FindingCategory = (typeof FINDING_CATEGORIES)[number];

/** OCR-style severity levels. */
export const FINDING_SEVERITIES = [
	"critical",
	"high",
	"medium",
	"low",
] as const;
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
export function generateCodeReviewWorkflow(): string {
	return `export const meta = {
  name: 'code_review',
  description: 'Structured multi-angle code review: per-file rule targeting + verify pass → ranked findings with category & severity',
  phases: [
    { title: 'Review' },
    { title: 'Verify' },
    { title: 'Report' },
  ],
}

const MAX_DIFF_CHARS = ${MAX_DIFF_CHARS}
const MAX_FILE_DIFF_CHARS = ${MAX_FILE_DIFF_CHARS}
const fileGroups = (args && args.fileGroups) || []
const diffSource = (args && args.diffSource) || 'git diff HEAD'

// ── Structured finding schema (OCR-style category + severity) ─────────────
const findingSchema = {
  type: 'object',
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          file: { type: 'string' },
          line: { type: 'number' },
          category: { type: 'string', enum: ${JSON.stringify(FINDING_CATEGORIES)} },
          severity: { type: 'string', enum: ${JSON.stringify(FINDING_SEVERITIES)} },
          summary: { type: 'string' },
          failure_scenario: { type: 'string' },
          suggestion: { type: 'string' },
        },
        required: ['file', 'line', 'category', 'severity', 'summary', 'failure_scenario'],
      },
    },
  },
  required: ['findings'],
}

// ── Phase 1: Review — one finder per rule-group, with matched instruction ──
phase('Review')

// Build a review task per group. Each finder gets its files' diffs + the
// group's resolved rule as a focused checklist (not a generic prompt).
const reviewTasks = fileGroups.map((group, groupIdx) => {
  // Bundle diffs for this group, capping per-file so a single large file
  // doesn't blow the prompt. Truncation is logged, not silent.
  const diffParts = []
  let totalChars = 0
  for (const file of group.files) {
    const rawDiff = group.perFileDiffs[file] || ''
    if (!rawDiff) continue
    const capped = rawDiff.length > MAX_FILE_DIFF_CHARS
      ? rawDiff.slice(0, MAX_FILE_DIFF_CHARS) + '\\n[... file diff truncated ...]'
      : rawDiff
    totalChars += capped.length
    diffParts.push('### ' + file + '\\n' + capped)
    if (totalChars > MAX_DIFF_CHARS) {
      log('Group ' + groupIdx + ' diff capped at ' + MAX_DIFF_CHARS + ' chars (' + (totalChars - MAX_DIFF_CHARS) + ' omitted across ' + group.files.length + ' files)')
      break
    }
  }
  const diffBlock = diffParts.join('\\n\\n')

  return () => agent(
    'You are a senior code reviewer. Review the changed files below for issues.\\n\\n' +
    '## Review checklist (matched to these files)\\n' + group.instruction + '\\n\\n' +
    '## Instructions\\n' +
    '- Use the read/grep tools to pull in any additional file context you need.\\n' +
    '- For each issue: name the exact file + line, classify its category and severity, ' +
    'and describe the concrete failure scenario.\\n' +
    '- Only report issues you can justify with evidence in the diff or file.\\n' +
    '- If a finding has a clear fix, include a short suggestion.\\n\\n' +
    '## Changed files (from ' + diffSource + ')\\n' + diffBlock,
    { label: 'finder-g' + groupIdx, tier: 'medium', schema: findingSchema }
  )
})

const groupResults = await parallel(reviewTasks)

// Flatten + tag with group index for traceability
const allFindings = groupResults.flatMap((r, groupIdx) => {
  const g = fileGroups[groupIdx]
  return ((r && r.findings) || []).map((f) => ({
    ...f,
    groupIndex: groupIdx,
    groupLayer: g ? g.layer : 'unknown',
  }))
})

// Deduplicate: same file + line + first 50 chars of summary → keep highest severity
const severityRank = { critical: 0, high: 1, medium: 2, low: 3 }
const seen = new Map()
for (const f of allFindings) {
  const key = (f.file || '') + ':' + (f.line || 0) + ':' + (f.summary || '').slice(0, 50)
  const existing = seen.get(key)
  if (!existing || severityRank[f.severity] < severityRank[existing.severity]) {
    seen.set(key, f)
  }
}
const uniqueFindings = [...seen.values()]

// Build a file → diff map from all groups so verifiers can see the code.
const fileDiffMap = {}
for (const g of fileGroups) {
  for (const file in g.perFileDiffs) {
    if (!fileDiffMap[file]) fileDiffMap[file] = g.perFileDiffs[file]
  }
}

// ── Phase 2: Verify — 3-way verdict with structured reasoning ─────────────
phase('Verify')
// NOTE: deliberately NOT using the verify() stdlib helper. verify() only
// returns a boolean real/not-real vote; this phase needs the 3-way
// CONFIRMED/PLAUSIBLE/REFUTED verdict + reasoning so the report can hedge.
const verdicts = uniqueFindings.length > 0
  ? await parallel(uniqueFindings.map((f, i) => () =>
      agent(
        'You are a verifier. Determine whether this code review finding is CONFIRMED, PLAUSIBLE, or REFUTED.\\n\\n' +
        'CONFIRMED = you can trace the exact failure in the code.\\n' +
        'PLAUSIBLE = concern is valid but not certain without more context.\\n' +
        'REFUTED = finding is wrong, already handled, or a false positive.\\n\\n' +
        'FINDING:\\n' +
        'File: ' + f.file + '\\n' +
        'Line: ' + f.line + '\\n' +
        'Category: ' + f.category + '\\n' +
        'Severity: ' + f.severity + '\\n' +
        'Summary: ' + f.summary + '\\n' +
        'Failure scenario: ' + f.failure_scenario + '\\n\\n' +
        'DIFF (' + f.file + '):\\n' + (fileDiffMap[f.file] ? (fileDiffMap[f.file].length > MAX_FILE_DIFF_CHARS ? fileDiffMap[f.file].slice(0, MAX_FILE_DIFF_CHARS) + '\\n[... truncated ...]' : fileDiffMap[f.file]) : '(no diff available)') + '\\n\\n' +
        'Respond with your verdict and a one-sentence reason.',
        {
          label: 'verify-' + (i + 1),
          schema: {
            type: 'object',
            properties: {
              verdict: { type: 'string', enum: ['CONFIRMED', 'PLAUSIBLE', 'REFUTED'] },
              reason: { type: 'string' },
            },
            required: ['verdict'],
          },
        }
      )
    ))
  : []

const surviving = uniqueFindings
  .map((f, i) => ({
    ...f,
    verdict: (verdicts[i] && verdicts[i].verdict) || 'PLAUSIBLE',
    verifyReason: (verdicts[i] && verdicts[i].reason) || '',
  }))
  .filter((f) => f.verdict !== 'REFUTED')

// ── Phase 3: Report — rank + synthesize ────────────────────────────────────
phase('Report')

// Rank: severity first (critical > high > medium > low), then category
// (bug/security > performance > maintainability > other > style/docs).
const categoryRank = { bug: 0, security: 1, performance: 2, maintainability: 3, test: 4, other: 5, documentation: 6, style: 7 }
surviving.sort((a, b) => {
  const sev = severityRank[a.severity] - severityRank[b.severity]
  if (sev !== 0) return sev
  return (categoryRank[a.category] ?? 5) - (categoryRank[b.category] ?? 5)
})
const top = surviving.slice(0, 15)

const synthesis = await agent(
  'You are a senior code reviewer writing the final report. Below are the verified findings ' +
  'from a structured, multi-angle code review (already ranked by severity). Write a concise ' +
  'markdown report: one paragraph per finding with file, line, category, severity, and the ' +
  'failure scenario. Group findings by severity (Critical/High first, then Medium, then Low). ' +
  'Note the total found vs shown.\\n\\n' +
  'FINDINGS JSON:\\n' + JSON.stringify(top, null, 2),
  { label: 'synthesis', tier: 'big' }
)

return {
  total: uniqueFindings.length,
  surviving: surviving.length,
  findings: top,
  report: synthesis,
  bySeverity: {
    critical: surviving.filter(f => f.severity === 'critical').length,
    high: surviving.filter(f => f.severity === 'high').length,
    medium: surviving.filter(f => f.severity === 'medium').length,
    low: surviving.filter(f => f.severity === 'low').length,
  },
  byCategory: {
    bug: surviving.filter(f => f.category === 'bug').length,
    security: surviving.filter(f => f.category === 'security').length,
    performance: surviving.filter(f => f.category === 'performance').length,
    maintainability: surviving.filter(f => f.category === 'maintainability').length,
    test: surviving.filter(f => f.category === 'test').length,
    style: surviving.filter(f => f.category === 'style').length,
    documentation: surviving.filter(f => f.category === 'documentation').length,
    other: surviving.filter(f => f.category === 'other').length,
  },
}`;
}
