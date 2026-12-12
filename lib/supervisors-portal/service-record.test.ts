import { describe, it, expect } from 'vitest'
import {
  formatShortDate, formatTenureWithDate, resolveDetachmentSince, formatOffenseLine,
  selectTopOffenses, countWarnings, type OffenseRow,
} from './service-record'

describe('formatShortDate', () => {
  it('formats noon-UTC anchored', () => {
    expect(formatShortDate('2020-01-05')).toBe('Jan 5, 2020')
  })
  it('returns null for null/invalid', () => {
    expect(formatShortDate(null)).toBeNull()
    expect(formatShortDate('not-a-date')).toBeNull()
  })
})

describe('formatTenureWithDate', () => {
  it('combines hire date + duration', () => {
    expect(formatTenureWithDate('2020-01-05', '2026-06-23')).toBe('Jan 5, 2020 · 6y 5m')
  })
  it('shows date only when tenure unavailable (future start)', () => {
    expect(formatTenureWithDate('2030-01-01', '2026-06-23')).toBe('Jan 1, 2030')
  })
  it('returns null when no start date', () => {
    expect(formatTenureWithDate(null, '2026-06-23')).toBeNull()
  })
})

describe('resolveDetachmentSince', () => {
  const mv = (o: Partial<{detachmentId: string; priorDetachmentId: string | null; effectiveDate: string | null; reviewStatus: string}>) => ({
    detachmentId: 'D1', priorDetachmentId: 'D0', effectiveDate: '2025-01-01', reviewStatus: 'deployed', ...o,
  })
  it('returns exact latest arrival into current detachment', () => {
    const r = resolveDetachmentSince([
      mv({ effectiveDate: '2024-01-01' }),
      mv({ effectiveDate: '2025-03-10' }),
    ], 'D1', '2020-01-01')
    expect(r).toEqual({ since: '2025-03-10', estimated: false })
  })
  it('ignores movements not arriving into the current detachment', () => {
    const r = resolveDetachmentSince([
      mv({ detachmentId: 'D2' }),               // arrived elsewhere
      mv({ priorDetachmentId: 'D1' }),          // left D1 (prior == current)
      mv({ reviewStatus: 'needs_review' }),     // not applied
    ], 'D1', '2020-05-01')
    expect(r).toEqual({ since: '2020-05-01', estimated: true })   // falls back to hire date
  })
  it('estimates from hire date when no arrival movement', () => {
    expect(resolveDetachmentSince([], 'D1', '2019-06-01')).toEqual({ since: '2019-06-01', estimated: true })
  })
  it('returns null when neither movement nor hire date', () => {
    expect(resolveDetachmentSince([], 'D1', null)).toEqual({ since: null, estimated: false })
  })
})

describe('formatOffenseLine', () => {
  it('numbers and joins label + date', () => {
    expect(formatOffenseLine(1, { label: 'AWOL', dateLabel: 'Jan 1, 2026' })).toBe('1. AWOL – Jan 1, 2026')
  })
  it('omits the dash when no date', () => {
    expect(formatOffenseLine(2, { label: 'Tardiness', dateLabel: null })).toBe('2. Tardiness')
  })
})

describe('selectTopOffenses', () => {
  const row = (o: Partial<OffenseRow>): OffenseRow => ({
    kind: 'offense', deviation: 'AWOL', date_reported: '2026-01-01', ...o,
  })
  it('keeps only kind=offense rows', () => {
    const out = selectTopOffenses([
      row({ deviation: 'AWOL' }),
      row({ kind: 'warning', deviation: 'Verbal warning' }),
    ])
    expect(out).toEqual([{ label: 'AWOL', dateLabel: 'Jan 1, 2026' }])
  })
  it('sorts date_reported DESC with nulls last', () => {
    const out = selectTopOffenses([
      row({ deviation: 'Old', date_reported: '2024-05-01' }),
      row({ deviation: 'Undated', date_reported: null }),
      row({ deviation: 'New', date_reported: '2026-03-10' }),
    ])
    expect(out.map((o) => o.label)).toEqual(['New', 'Old', 'Undated'])
    expect(out[2].dateLabel).toBeNull()
  })
  it('is stable — ties (incl. all-null dates) keep input order', () => {
    const out = selectTopOffenses([
      row({ deviation: 'First', date_reported: null }),
      row({ deviation: 'Second', date_reported: null }),
      row({ deviation: 'Third', date_reported: null }),
    ])
    expect(out.map((o) => o.label)).toEqual(['First', 'Second', 'Third'])
  })
  it('caps at 20 by default (after sorting) and honours an explicit cap', () => {
    const rows = Array.from({ length: 25 }, (_, i) =>
      row({ deviation: `O${i}`, date_reported: `2026-01-${String(i + 1).padStart(2, '0')}` }))
    expect(selectTopOffenses(rows)).toHaveLength(20)
    // Cap applies AFTER the DESC sort — the most recent survive.
    expect(selectTopOffenses(rows, 2).map((o) => o.label)).toEqual(['O24', 'O23'])
  })
  it("falls back to '(no deviation)' when deviation is null", () => {
    expect(selectTopOffenses([row({ deviation: null })])[0].label).toBe('(no deviation)')
  })
  it('does not mutate the input array', () => {
    const rows = [
      row({ deviation: 'B', date_reported: '2024-01-01' }),
      row({ deviation: 'A', date_reported: '2026-01-01' }),
    ]
    const snapshot = [...rows]
    selectTopOffenses(rows)
    expect(rows).toEqual(snapshot)
  })
})

describe('countWarnings', () => {
  it('counts kind=warning rows only, ignoring offenses', () => {
    expect(countWarnings([
      { kind: 'warning', deviation: 'Verbal', date_reported: null },
      { kind: 'offense', deviation: 'AWOL', date_reported: '2026-01-01' },
      { kind: 'warning', deviation: null, date_reported: '2025-12-01' },
    ])).toBe(2)
  })
  it('returns 0 for empty input', () => {
    expect(countWarnings([])).toBe(0)
  })
})
