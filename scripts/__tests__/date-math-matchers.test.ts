// Unit test for the date-math guard's matcher
// (`scripts/lib/date-math-matchers.mjs`, used by `npm run lint:date-math`).
//
// Every bug this guard can ship is silent: a matcher that matches nothing, or
// an exemption that swallows more than it should, prints the same clean run as
// one that inspected everything. So this file is dominated by NEGATIVES — what
// must NOT be flagged, and what must still be flagged despite looking safe —
// plus one positive control per method so "no violations" can never mean
// "did not look".

import { describe, it, expect } from 'vitest'
import { DATE_MATH_RE, OK_RE, isCommentLine, analyzeSource } from '../lib/date-math-matchers.mjs'

type Violation = { line: number; kind: string; text: string }
const violations = (src: string): Violation[] => analyzeSource(src) as Violation[]
const kinds = (src: string) => violations(src).map((v) => v.kind)

describe('positive controls — the shape is seen at all', () => {
  it('flags setUTCDate', () => {
    expect(kinds('d.setUTCDate(d.getUTCDate() + 1)')).toEqual(['setUTCDate'])
  })
  it('flags setUTCMonth', () => {
    expect(kinds('d.setUTCMonth(d.getUTCMonth() + n)')).toEqual(['setUTCMonth'])
  })
  it('flags setUTCFullYear', () => {
    expect(kinds('d.setUTCFullYear(d.getUTCFullYear() - 1)')).toEqual(['setUTCFullYear'])
  })
  it('flags a call on a multi-statement line', () => {
    expect(kinds('const d = new Date(x); d.setUTCMonth(1)')).toEqual(['setUTCMonth'])
  })
  it('flags a call on a chained / member receiver and with whitespace before the paren', () => {
    expect(kinds('this.cursor.setUTCDate (1)')).toEqual(['setUTCDate'])
    expect(kinds('new Date(a).setUTCDate(5)')).toEqual(['setUTCDate'])
  })
  it('flags a call that is not at the start of the line (indented, after a statement)', () => {
    expect(kinds('      if (n) d.setUTCDate(1)')).toEqual(['setUTCDate'])
  })
  it('flags a match inside a string literal (grep-grade: no sibling skips strings)', () => {
    expect(kinds("const s = 'd.setUTCDate(1)'")).toEqual(['setUTCDate'])
  })
  it('reports the 1-based line number and trimmed text, one finding per line', () => {
    const src = 'const a = 1\n  d.setUTCDate(1); d.setUTCMonth(2)\n'
    expect(violations(src)).toEqual([{ line: 2, kind: 'setUTCDate', text: 'd.setUTCDate(1); d.setUTCMonth(2)' }])
  })
  it('reports every offending line', () => {
    expect(violations('d.setUTCDate(1)\nok()\nd.setUTCFullYear(1)').map((v) => v.line)).toEqual([1, 3])
  })
})

describe('not the shape — must NOT be flagged', () => {
  it('does not flag the clock-time setters', () => {
    expect(kinds('d.setUTCHours(0, 0, 0, 0)')).toEqual([])
    expect(kinds('d.setUTCMinutes(5)')).toEqual([])
    expect(kinds('d.setUTCSeconds(5)')).toEqual([])
    expect(kinds('d.setUTCMilliseconds(5)')).toEqual([])
  })
  it('does not flag the readers', () => {
    expect(kinds('d.getUTCDate() + d.getUTCMonth() + d.getUTCFullYear()')).toEqual([])
  })
  it('does not flag the host-local setters (a different guard family owns those)', () => {
    expect(kinds('d.setDate(1); d.setMonth(1); d.setFullYear(1)')).toEqual([])
  })
  it('does not flag the name without a call', () => {
    expect(kinds('const fn = d.setUTCDate')).toEqual([])
    expect(kinds('function setUTCDate(x) {}')).toEqual([])
  })
  it('does not flag a `//` comment line', () => {
    expect(kinds('// d.setUTCDate(d.getUTCDate() + 1)')).toEqual([])
    expect(kinds('    // d.setUTCMonth(1)')).toEqual([])
  })
  it('does not flag block-comment lines', () => {
    expect(kinds('/* d.setUTCDate(1) */')).toEqual([])
    expect(kinds(' * d.setUTCFullYear(1)')).toEqual([])
  })
  it('does not flag a match after `//` on a code line', () => {
    expect(kinds('const n = 1 // d.setUTCDate(2)')).toEqual([])
  })
  it('does still flag a `//` that is inside a string before the call', () => {
    expect(kinds("const u = 'http://x'; d.setUTCDate(1)")).toEqual(['setUTCDate'])
  })
})

describe('opt-out — `// date-math-ok: <reason>`', () => {
  it('is honoured with a reason on the same line', () => {
    expect(kinds('d.setUTCDate(1) // date-math-ok: input pre-validated by the caller')).toEqual([])
  })
  it('is honoured with a reason on the comment line directly above', () => {
    expect(kinds('// date-math-ok: bounded to one month\nd.setUTCMonth(1)')).toEqual([])
  })
  it('is NOT honoured bare (no reason) on the same line', () => {
    expect(kinds('d.setUTCDate(1) // date-math-ok:')).toEqual(['setUTCDate'])
    expect(kinds('d.setUTCDate(1) // date-math-ok:   ')).toEqual(['setUTCDate'])
  })
  it('is NOT honoured bare on the line above', () => {
    expect(kinds('// date-math-ok:\nd.setUTCDate(1)')).toEqual(['setUTCDate'])
  })
  it('is NOT honoured from two lines above', () => {
    expect(kinds('// date-math-ok: because\nconst x = 1\nd.setUTCDate(1)')).toEqual(['setUTCDate'])
  })
  it('is NOT honoured from a CODE line above (only a comment line counts)', () => {
    expect(kinds('foo() // date-math-ok: because\nd.setUTCDate(1)')).toEqual(['setUTCDate'])
  })
  it('is NOT honoured when it is a different guard marker', () => {
    expect(kinds('d.setUTCDate(1) // utc-today-ok: because')).toEqual(['setUTCDate'])
  })
  it('silences only its own line', () => {
    expect(violations('// date-math-ok: ok\nd.setUTCDate(1)\nd.setUTCDate(2)').map((v) => v.line)).toEqual([3])
  })
})

describe('exports', () => {
  it('OK_RE needs a non-space reason', () => {
    expect(OK_RE.test('// date-math-ok: x')).toBe(true)
    expect(OK_RE.test('// date-math-ok:')).toBe(false)
    expect(OK_RE.test('// date-math-ok: ')).toBe(false)
  })
  it('DATE_MATH_RE names exactly the three calendar mutators', () => {
    const names = (s: string) => [...s.matchAll(new RegExp(DATE_MATH_RE.source, 'g'))].map((m) => m[1])
    expect(names('.setUTCDate(.setUTCMonth(.setUTCFullYear(.setUTCHours(')).toEqual([
      'setUTCDate',
      'setUTCMonth',
      'setUTCFullYear',
    ])
  })
  it('isCommentLine recognises //, /* and *', () => {
    expect(isCommentLine('  // x')).toBe(true)
    expect(isCommentLine('/* x')).toBe(true)
    expect(isCommentLine(' * x')).toBe(true)
    expect(isCommentLine('x // y')).toBe(false)
  })
})
