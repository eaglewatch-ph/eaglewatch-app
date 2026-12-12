// Matchers and pure analysis for the date-math guard
// (`scripts/check-date-math.mjs` / `npm run lint:date-math`).
//
// THE SHAPE. A hand-rolled calendar-date shift: any `.setUTCDate(`,
// `.setUTCMonth(` or `.setUTCFullYear(` call, almost always as
//
//     const d = new Date(`${day}T12:00:00Z`)
//     d.setUTCDate(d.getUTCDate() + n)
//     return d.toISOString().slice(0, 10)
//
// WHY IT IS BANNED (docs/agent-guide/architecture.md#a5). The three engines disagree on an
// IMPOSSIBLE day. `new Date('2026-02-30T12:00:00Z')` is Invalid Date on every
// engine, but the setUTC* mutators are lenient about overflow only where the
// engine is: V8 (Node, Chrome, Vercel) rolls 2026-02-30 into 2026-03-02, while
// JavaScriptCore (every iPhone, every iOS browser) throws RangeError from the
// following `toISOString()`. So a hand-rolled shift passes every Node test and
// every desktop check and then crashes on a guard's phone. The helpers in
// lib/datetime/pht.ts — `addDaysPHT`, `addMonthsPHT`, `addYearsPHT`,
// `eachDayPHT`, `mondayOfWeekPHT`, `dayOfWeekPHT` — return V8's answer on
// every engine, so migrating a site changes nothing on the server and removes
// the crash on the phone. lib/datetime/** is excluded from the scan: the
// helpers are the one place allowed to do this arithmetic.
//
// WHAT IS NOT THE SHAPE — each one tested in
// scripts/__tests__/date-math-matchers.test.ts:
//   • `.setUTCHours(` / `.setUTCMinutes(` / `.setUTCSeconds(` / `.setUTCMilliseconds(`
//     — they set a clock time, not a calendar day, and cannot roll a month.
//   • a comment line, or a match sitting after `//` on a code line.
//   • `// date-math-ok: <reason>` on the line, or on the comment line directly
//     above it. The reason is REQUIRED — a bare marker silences nothing.
//
// Grep-grade, like its siblings: it reads lines, not an AST, and a match inside
// a string literal is reported (no sibling skips those; nothing legitimate
// spells these calls in a string). A DATE-VALUED shift spelled some other way
// (`new Date(y, m + 1, 0)` host-local, `Date.UTC(y, m, d + n)`) is out of scope.

import { hasLineCommentBefore } from './timezone-hydration-matchers.mjs'

/** The three calendar mutators. `\b` after the name is implied by the `\(`. */
export const DATE_MATH_RE = /\.(setUTCDate|setUTCMonth|setUTCFullYear)\s*\(/g

/** The in-place opt-out. The reason is mandatory: `\S` after the colon. */
export const OK_RE = /\/\/\s*date-math-ok:\s*\S/

/** True when `text` (a whole line) is a comment line: `//`, `*`, `/*`. */
export function isCommentLine(text) {
  const t = text.trim()
  return t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')
}

/** Opt-out applies if the marker (with a reason) is on this line or on the
 *  comment line directly above. */
export function optOutApplies(lines, i) {
  if (OK_RE.test(lines[i])) return true
  const prev = lines[i - 1]
  return prev != null && isCommentLine(prev) && OK_RE.test(prev)
}

/**
 * Every violation in one source text: `{ line, kind, text }` with kind the
 * mutator name (`setUTCDate` | `setUTCMonth` | `setUTCFullYear`). One finding
 * per line — a line with two calls reports the first.
 */
export function analyzeSource(text) {
  const lines = text.split('\n')
  const out = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (isCommentLine(line)) continue
    if (optOutApplies(lines, i)) continue

    DATE_MATH_RE.lastIndex = 0
    let m
    while ((m = DATE_MATH_RE.exec(line)) !== null) {
      if (hasLineCommentBefore(line.slice(0, m.index))) continue
      out.push({ line: i + 1, kind: m[1], text: line.trim() })
      break
    }
  }
  return out
}
