// Matchers and pure analysis for the naive-day-bounds guard
// (`scripts/check-naive-day-bounds.mjs` / `npm run lint:day-bounds`).
//
// THE SHAPE. A PHT calendar date glued to a day-edge suffix that names no zone:
//
//     `${date}T00:00:00.000Z`   `${date}T23:59:59.999Z`
//     `${date}T00:00:00Z`       date + 'T23:59:59'
//
// Postgres (session UTC) and `new Date()` on Vercel read that as UTC midnight,
// which is 08:00 PHT — so a "day" filter drops the first eight hours of the PHT
// day and bleeds in eight hours of the previous one (docs/agent-guide/architecture.md#a5).
// The fix is `phtDayBoundsUtc(date)` from lib/datetime/pht.ts, or an explicit
// `+08:00` offset on the literal.
//
// WHAT IS NOT THE SHAPE — deliberately exempt, each one tested below:
//   • a labelled offset: `${d}T00:00:00+08:00`, `${d}T23:59:59.999+08:00`.
//   • a literal instant: '2026-06-22T00:00:00.000Z' — no dynamic date in front.
//     Test fixtures are full of these and they are fixed moments, not bounds.
//   • a START suffix used for date ARITHMETIC — `new Date(d + 'T00:00:00Z')`,
//     `Date.parse(d + 'T00:00:00Z')`: both operands share the anchor, so a
//     diff or a `getUTC*` read is zone-stable. Only a START suffix that stays a
//     STRING (a `.gte()` argument, a `cutoff` const) is a bound. An END suffix
//     is a bound wherever it sits — nobody anchors arithmetic at 23:59:59, and
//     `new Date(dateTo + 'T23:59:59')` is the zone-less variant that parses in
//     the RUNTIME zone (UTC during SSR, PHT in the browser → hydration drift).
//   • a comment line, or a match sitting after `//` on a code line.
//   • `// day-bounds-ok: <reason>` on the line, or on the comment line directly
//     above it. The reason is REQUIRED — a bare marker silences nothing.
//
// A `-08:00` offset on a dynamic date is reported separately as `wrong-offset`
// and is never baselined: the Philippines has never been at -08:00, so it is a
// sign typo (found once, DutyPatternPanel, 2026-09-08).
//
// A SECOND, unrelated-looking shape is the same bug class: `.setHours(0, 0, 0,
// 0)` / `.setHours(23, 59, …)` mutate a Date object's HOST-LOCAL wall clock —
// on Vercel that's UTC, i.e. 08:00 PHT, exactly like the naive string bounds
// above. `.setUTCHours(...)` is the fix and must never be flagged (it does not
// even contain the literal substring `.setHours(`, so no special-casing is
// needed to exempt it). Found once — app/dashboard/reports/guard/soundoff/new/
// page.tsx's `todayMidnight`, fixed alongside this guard rule, 2026-09-30.
//
// Grep-grade, like its siblings: it reads lines, not an AST. Every exemption
// above is a place it can fail OPEN, which is why the test file is dominated
// by negatives — see `scripts/__tests__/naive-day-bounds-matchers.test.ts`.

import { hasLineCommentBefore } from './timezone-hydration-matchers.mjs'

/** A dynamic date immediately before the suffix: a `${…}` interpolation, or a
 *  `+ '` / `+ "` / `` + ` `` concatenation. A literal `'2026-06-22T00:…'` has
 *  neither and is not matched. */
const DYN = String.raw`(?:\$\{[^}]*\}|\+\s*['"\`])`

/** What may NOT follow the suffix for it to count as zone-less: an offset
 *  (`+08`, `-08`), more digits, or a `.millis` group the optional part did not
 *  consume (otherwise `T00:00:00.000+08:00` would match as `T00:00:00` after
 *  backtracking — the exact false positive the `\.\d` arm exists to stop). */
const NOT_ZONED = String.raw`(?![+\-]\d{2}|\.\d|\d)`

export const END_BOUND_RE = new RegExp(DYN + String.raw`T23:59:59(?:\.999)?Z?` + NOT_ZONED, 'g')
export const START_BOUND_RE = new RegExp(DYN + String.raw`T00:00:00(?:\.000)?Z?` + NOT_ZONED, 'g')
export const WRONG_OFFSET_RE = new RegExp(DYN + String.raw`T\d{2}:\d{2}:\d{2}(?:\.\d+)?-08:00`, 'g')

/** `.setHours(0, 0, 0, 0)` (any whitespace around the commas) — host-local
 *  start-of-day. Deliberately requires all four zero args (a call with fewer
 *  args is a different, less common shape) and does NOT match
 *  `.setUTCHours(...)`, which has no `.setHours(` substring at all. */
export const SETHOURS_START_RE = /\.setHours\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)/g
/** `.setHours(23, 59, …)` — host-local end-of-day. Only the first two args are
 *  required (seconds/millis vary: `59, 59, 999` vs `59, 0, 0`). */
export const SETHOURS_END_RE = /\.setHours\(\s*23\s*,\s*59\b/g

/** The in-place opt-out. The reason is mandatory: `\S` after the colon. */
export const OK_RE = /\/\/\s*day-bounds-ok:\s*\S/

/** True when `text` (a whole line) is a comment line: `//`, `*`, `/*`. */
export function isCommentLine(text) {
  const t = text.trim()
  return t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')
}

/**
 * Is the match at `col` inside the argument list of a `new Date(` or
 * `Date.parse(` call that opened earlier on the same line? Counts parens
 * between the call's `(` and the match: still positive ⇒ still inside.
 */
export function isInsideDateCtor(line, col) {
  const before = line.slice(0, col)
  const re = /(?:new\s+Date|Date\.parse)\s*\(/g
  let last = null
  let m
  while ((m = re.exec(before)) !== null) last = m.index + m[0].length
  if (last == null) return false
  const between = before.slice(last)
  let depth = 1
  for (const ch of between) {
    if (ch === '(') depth++
    else if (ch === ')') depth--
    if (depth === 0) return false
  }
  return true
}

/** Opt-out applies if the marker (with a reason) is on this line or on the
 *  comment line directly above. */
export function optOutApplies(lines, i) {
  if (OK_RE.test(lines[i])) return true
  const prev = lines[i - 1]
  return prev != null && isCommentLine(prev) && OK_RE.test(prev)
}

/**
 * Every violation in one source text: `{ line, kind, text }` with kind one of
 * `end` (a zone-less 23:59:59 on a dynamic date), `start` (a zone-less
 * 00:00:00 kept as a string) or `wrong-offset` (`-08:00`).
 */
export function analyzeSource(text) {
  const lines = text.split('\n')
  const out = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (isCommentLine(line)) continue
    if (optOutApplies(lines, i)) continue

    const hits = []
    for (const [kind, re] of [
      ['wrong-offset', WRONG_OFFSET_RE],
      ['end', END_BOUND_RE],
      ['start', START_BOUND_RE],
      ['end', SETHOURS_END_RE],
      ['start', SETHOURS_START_RE],
    ]) {
      re.lastIndex = 0
      let m
      while ((m = re.exec(line)) !== null) {
        if (hasLineCommentBefore(line.slice(0, m.index))) continue
        if (kind === 'start' && isInsideDateCtor(line, m.index)) continue
        hits.push({ kind, col: m.index })
      }
    }
    if (hits.length === 0) continue
    // One violation per line, worst kind first: a wrong offset outranks a bound.
    hits.sort((a, b) => a.col - b.col)
    const kind = hits.some((h) => h.kind === 'wrong-offset')
      ? 'wrong-offset'
      : hits.some((h) => h.kind === 'end') ? 'end' : 'start'
    out.push({ line: i + 1, kind, text: line.trim() })
  }
  return out
}
