// Unit test for the naive-day-bounds guard's matchers
// (`scripts/lib/naive-day-bounds-matchers.mjs`, used by `npm run lint:day-bounds`).
//
// Every bug this guard can ship is silent: a matcher that matches nothing, or
// an exemption that swallows more than it should, prints the same clean run as
// one that inspected everything. So this file is dominated by NEGATIVES — what
// must NOT satisfy an exemption, and what must still be flagged despite looking
// safe — plus one positive control per shape so "no violations" can never mean
// "did not look".

import { describe, it, expect } from 'vitest'
import {
  END_BOUND_RE,
  START_BOUND_RE,
  WRONG_OFFSET_RE,
  OK_RE,
  isInsideDateCtor,
  analyzeSource,
} from '../lib/naive-day-bounds-matchers.mjs'

type Violation = { line: number; kind: 'end' | 'start' | 'wrong-offset'; text: string }
// The matcher is plain JS, so `kind` infers as `string`; narrow it here once.
const violations = (src: string): Violation[] => analyzeSource(src) as Violation[]
const kinds = (src: string) => violations(src).map((v) => v.kind)

describe('positive controls — the shape is seen at all', () => {
  it('flags a template end bound with millis and Z', () => {
    expect(kinds('query.lte(\'created_at\', `${to}T23:59:59.999Z`)')).toEqual(['end'])
  })
  it('flags a template start bound with millis and Z', () => {
    expect(kinds('query.gte(\'created_at\', `${from}T00:00:00.000Z`)')).toEqual(['start'])
  })
  it('flags the bare-Z variants', () => {
    expect(kinds('q.gte(\'x\', `${from}T00:00:00Z`)')).toEqual(['start'])
    expect(kinds('q.lte(\'x\', `${to}T23:59:59Z`)')).toEqual(['end'])
  })
  it('flags the zone-less variants (no Z at all)', () => {
    expect(kinds('.gte(\'submitted_at\', `${start}T00:00:00`)')).toEqual(['start'])
    expect(kinds('const to = new Date(dateTo + \'T23:59:59\').getTime()')).toEqual(['end'])
  })
  it('flags string concatenation with single, double and back quotes', () => {
    expect(kinds("const cutoff = isoDate + 'T23:59:59.999Z'")).toEqual(['end'])
    expect(kinds('const cutoff = isoDate + "T23:59:59.999Z"')).toEqual(['end'])
    expect(kinds('const cutoff = isoDate + `T00:00:00Z`')).toEqual(['start'])
  })
  it('flags a start bound kept as a string const', () => {
    expect(kinds('const cutoff = `${beforeDate}T00:00:00Z`')).toEqual(['start'])
  })
  it('flags an interpolation that itself contains a call', () => {
    expect(kinds('const sinceIso = `${addDaysPHT(todayPHT(), -7)}T00:00:00.000Z`')).toEqual(['start'])
  })
  it('reports the 1-based line number and trimmed text', () => {
    const src = 'const a = 1\n  const b = `${d}T23:59:59.999Z`\n'
    expect(violations(src)).toEqual([{ line: 2, kind: 'end', text: 'const b = `${d}T23:59:59.999Z`' }])
  })
})

describe('exempt — labelled offsets', () => {
  it('does not flag +08:00 on either edge, with or without millis', () => {
    expect(kinds('`${d}T00:00:00+08:00`')).toEqual([])
    expect(kinds('`${d}T23:59:59+08:00`')).toEqual([])
    expect(kinds('`${d}T00:00:00.000+08:00`')).toEqual([])
    expect(kinds('`${d}T23:59:59.999+08:00`')).toEqual([])
    expect(kinds("cutoff + 'T00:00:00+08:00'")).toEqual([])
  })
  it('does not backtrack past the millis to fake a bare match', () => {
    // `T23:59:59.999+08:00` must not match as `T23:59:59` followed by `.999`.
    END_BOUND_RE.lastIndex = 0
    expect(END_BOUND_RE.test('`${d}T23:59:59.999+08:00`')).toBe(false)
    START_BOUND_RE.lastIndex = 0
    expect(START_BOUND_RE.test('`${d}T00:00:00.000+08:00`')).toBe(false)
  })
  it('does not flag a longer time (not a day edge)', () => {
    expect(kinds('`${d}T00:00:01Z`')).toEqual([])
    expect(kinds('`${d}T12:00:00Z`')).toEqual([])
  })
})

describe('exempt — literal instants', () => {
  it('ignores a fixed ISO literal with no dynamic date in front', () => {
    expect(kinds("const NOW = '2026-06-22T00:00:00.000Z'")).toEqual([])
    expect(kinds("expect(x).toBe('2026-03-01T23:59:59.999Z')")).toEqual([])
  })
})

describe('exempt — start suffix used for arithmetic', () => {
  it('ignores a start anchor inside new Date(...)', () => {
    expect(kinds("const a = new Date(start + 'T00:00:00Z').getTime()")).toEqual([])
    expect(kinds('const d = new Date(`${schedDate}T00:00:00.000Z`).toISOString()')).toEqual([])
  })
  it('ignores a start anchor inside Date.parse(...)', () => {
    expect(kinds("const a = Date.parse(from + 'T00:00:00Z') - n * DAY_MS")).toEqual([])
  })
  it('ignores both operands of a diff on one line', () => {
    expect(kinds("(new Date(to + 'T00:00:00Z').getTime() - new Date(from + 'T00:00:00Z').getTime())")).toEqual([])
  })
  it('ignores a nested Date.parse inside new Date', () => {
    expect(kinds("new Date(Date.parse(today + 'T00:00:00Z') - 90 * 86_400_000).toISOString()")).toEqual([])
  })
  it('still flags a start STRING that merely follows a closed new Date() on the line', () => {
    expect(kinds("const x = new Date().getTime(); const s = `${d}T00:00:00Z`")).toEqual(['start'])
  })
  it('NEVER exempts an end suffix, even inside new Date(...)', () => {
    expect(kinds("const to = new Date(dateTo + 'T23:59:59').getTime()")).toEqual(['end'])
    expect(kinds("expiresAt: new Date(customDate + 'T23:59:59').toISOString()")).toEqual(['end'])
  })
})

describe('isInsideDateCtor', () => {
  it('is true only while the call is still open', () => {
    const open = "new Date(d + 'T00:00:00Z')"
    expect(isInsideDateCtor(open, open.indexOf("+ '"))).toBe(true)
    const closed = "new Date(x).getTime() + `${d}T00:00:00Z`"
    expect(isInsideDateCtor(closed, closed.indexOf('${'))).toBe(false)
  })
  it('is false with no constructor on the line', () => {
    expect(isInsideDateCtor('`${d}T00:00:00Z`', 0)).toBe(false)
  })
})

describe('exempt — comments', () => {
  it('ignores a whole-line comment and a JSDoc line', () => {
    expect(kinds('// PHT day bounds, not the naive `${date}T00:00:00.000Z` shape')).toEqual([])
    expect(kinds(' * The naive `${date}T00:00:00Z` shape treats the PHT date as')).toEqual([])
  })
  it('ignores a match after // on a code line, but not one inside a string URL', () => {
    expect(kinds('const x = 1 // was `${d}T23:59:59.999Z`')).toEqual([])
    expect(kinds("const u = 'https://x.test/' + `${d}T23:59:59.999Z`")).toEqual(['end'])
  })
})

describe('opt-out marker', () => {
  it('requires a reason', () => {
    expect(OK_RE.test('// day-bounds-ok: server-generated column, whole-day granularity is fine')).toBe(true)
    expect(OK_RE.test('// day-bounds-ok:')).toBe(false)
    expect(OK_RE.test('// day-bounds-ok')).toBe(false)
  })
  it('silences the line when the marker is on the line or the comment above', () => {
    expect(kinds('q.lte(\'x\', `${to}T23:59:59.999Z`) // day-bounds-ok: legacy audit-log export')).toEqual([])
    expect(kinds('// day-bounds-ok: legacy audit-log export\nq.lte(\'x\', `${to}T23:59:59.999Z`)')).toEqual([])
  })
  it('does NOT silence with a bare marker, or a marker two lines up', () => {
    expect(kinds('q.lte(\'x\', `${to}T23:59:59.999Z`) // day-bounds-ok:')).toEqual(['end'])
    expect(kinds('// day-bounds-ok: reason\n\nq.lte(\'x\', `${to}T23:59:59.999Z`)')).toEqual(['end'])
  })
})

describe('wrong offset', () => {
  it('flags -08:00 on a dynamic date as wrong-offset, on either edge', () => {
    expect(kinds('.gte(\'submitted_at\', `${startStr}T00:00:00-08:00`)')).toEqual(['wrong-offset'])
    expect(kinds('.lte(\'submitted_at\', `${endStr}T23:59:59-08:00`)')).toEqual(['wrong-offset'])
  })
  it('outranks a bound on the same line and ignores +08:00', () => {
    expect(kinds('`${a}T23:59:59.999Z` + `${b}T00:00:00-08:00`')).toEqual(['wrong-offset'])
    WRONG_OFFSET_RE.lastIndex = 0
    expect(WRONG_OFFSET_RE.test('`${d}T00:00:00+08:00`')).toBe(false)
  })
})

describe('one violation per line', () => {
  it('collapses a gte/lte pair on one line to one entry, end outranking start', () => {
    expect(kinds('q.gte(\'x\', `${a}T00:00:00Z`).lte(\'x\', `${b}T23:59:59.999Z`)')).toEqual(['end'])
  })
})

describe('host-local .setHours day bounds', () => {
  it('flags .setHours(0, 0, 0, 0) — host-local start of day', () => {
    expect(kinds('d.setHours(0, 0, 0, 0)')).toEqual(['start'])
  })
  it('flags the no-space variant', () => {
    expect(kinds('d.setHours(0,0,0,0)')).toEqual(['start'])
  })
  it('flags .setHours(23, 59, …) — host-local end of day, any seconds/millis', () => {
    expect(kinds('d.setHours(23, 59, 59, 999)')).toEqual(['end'])
    expect(kinds('d.setHours(23, 59, 0, 0)')).toEqual(['end'])
    expect(kinds('d.setHours(23,59,59,999)')).toEqual(['end'])
  })
  it('flags the exact shape from the sound-off page bug (page.tsx, fixed 2026-09-30)', () => {
    expect(
      kinds(
        'const todayMidnight = (() => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.toISOString() })()',
      ),
    ).toEqual(['start'])
  })
  it('does NOT flag setUTCHours — that is the fix, not the bug', () => {
    expect(kinds('d.setUTCHours(0, 0, 0, 0)')).toEqual([])
    expect(kinds('d.setUTCHours(23, 59, 59, 999)')).toEqual([])
  })
  it('honours the day-bounds-ok opt-out, on the line or the comment above', () => {
    expect(kinds('d.setHours(0, 0, 0, 0) // day-bounds-ok: local display only, not a query bound')).toEqual([])
    expect(
      kinds('// day-bounds-ok: local display only, not a query bound\nd.setHours(0, 0, 0, 0)'),
    ).toEqual([])
    // A bare marker (no reason) still silences nothing.
    expect(kinds('d.setHours(0, 0, 0, 0) // day-bounds-ok:')).toEqual(['start'])
  })
  it('does not require a dynamic date in front — the call itself is the bug', () => {
    expect(kinds('someDate.setHours(0, 0, 0, 0)')).toEqual(['start'])
  })
})
