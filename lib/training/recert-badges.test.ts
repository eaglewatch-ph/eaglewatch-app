import { describe, it, expect } from 'vitest'
import { recertBadgesFor, type RecertBadgeRow } from './recert-summary'

// Fixed "now": 2026-06-22T00:00:00Z
const DAY = 24 * 60 * 60 * 1000
const NOW = Date.parse('2026-06-22T00:00:00.000Z')

/** Helper: build a RecertBadgeRow with sensible defaults. */
function mk(employeeId: string, overrides: Partial<Omit<RecertBadgeRow, 'employeeId'>> = {}): RecertBadgeRow {
  return {
    employeeId,
    completedAt: '2026-06-01T00:00:00.000Z',
    intervalValue: null,
    intervalUnit: null,
    ...overrides,
  }
}

/** A completion that is overdue as of NOW (completed > 12 months ago on a 12-month cycle). */
const OVERDUE_12M = { intervalValue: 12, intervalUnit: 'months' as const, completedAt: new Date(NOW - 400 * DAY).toISOString() }
/** A completion that is due_soon as of NOW (due in ~7 days on a 14-day cycle). */
const DUE_SOON_14D = { intervalValue: 14, intervalUnit: 'days' as const, completedAt: new Date(NOW - 8 * DAY).toISOString() }
/** A completion that is up_to_date as of NOW (completed 30 days ago on a 24-month cycle). */
const UP_TO_DATE_24M = { intervalValue: 24, intervalUnit: 'months' as const, completedAt: new Date(NOW - 30 * DAY).toISOString() }

describe('recertBadgesFor', () => {
  it('empty input returns {}', () => {
    expect(recertBadgesFor([], NOW)).toEqual({})
  })

  it('worst-state selection: overdue wins over due_soon for the same guard', () => {
    const rows: RecertBadgeRow[] = [
      mk('g1', OVERDUE_12M),
      mk('g1', DUE_SOON_14D),
    ]
    const result = recertBadgesFor(rows, NOW)
    expect(result['g1']).toBe('overdue')
  })

  it('due_soon wins over up_to_date for the same guard', () => {
    const rows: RecertBadgeRow[] = [
      mk('g1', DUE_SOON_14D),
      mk('g1', UP_TO_DATE_24M),
    ]
    const result = recertBadgesFor(rows, NOW)
    expect(result['g1']).toBe('due_soon')
  })

  it('collapse: up_to_date maps to none', () => {
    const rows: RecertBadgeRow[] = [mk('g1', UP_TO_DATE_24M)]
    const result = recertBadgesFor(rows, NOW)
    expect(result['g1']).toBe('none')
  })

  it('non-recurring only (null interval) → none', () => {
    const rows: RecertBadgeRow[] = [
      mk('g1', { completedAt: '2020-01-01T00:00:00.000Z', intervalValue: null, intervalUnit: null }),
    ]
    const result = recertBadgesFor(rows, NOW)
    expect(result['g1']).toBe('none')
  })

  it('a guard present with all-none cycles is still keyed with none', () => {
    const rows: RecertBadgeRow[] = [
      mk('g1', { intervalValue: null, intervalUnit: null }),
    ]
    const result = recertBadgesFor(rows, NOW)
    expect(Object.prototype.hasOwnProperty.call(result, 'g1')).toBe(true)
    expect(result['g1']).toBe('none')
  })

  it('multiple guards are independent', () => {
    const rows: RecertBadgeRow[] = [
      mk('g1', OVERDUE_12M),
      mk('g2', DUE_SOON_14D),
      mk('g3', UP_TO_DATE_24M),
      mk('g4'),                          // non-recurring
    ]
    const result = recertBadgesFor(rows, NOW)
    expect(result['g1']).toBe('overdue')
    expect(result['g2']).toBe('due_soon')
    expect(result['g3']).toBe('none')
    expect(result['g4']).toBe('none')
    expect(Object.keys(result)).toHaveLength(4)
  })

  it('every input employeeId is present in the output (no missing keys)', () => {
    const rows: RecertBadgeRow[] = [
      mk('g1', OVERDUE_12M),
      mk('g2', { intervalValue: null, intervalUnit: null }),
    ]
    const result = recertBadgesFor(rows, NOW)
    expect(Object.keys(result).sort()).toEqual(['g1', 'g2'])
  })

  it('guards not in the input are NOT keyed', () => {
    const result = recertBadgesFor([mk('g1', OVERDUE_12M)], NOW)
    expect(Object.prototype.hasOwnProperty.call(result, 'g2')).toBe(false)
  })
})
