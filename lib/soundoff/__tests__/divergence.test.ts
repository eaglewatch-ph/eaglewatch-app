import { describe, it, expect } from 'vitest'
import { findDayoffDivergences, type DivergenceCellInput, type DivergenceSoundoffInput } from '../divergence'

const GUARD = 'guard-1'

function cell(overrides: Partial<DivergenceCellInput>): DivergenceCellInput {
  return {
    id: 'cell-1',
    guard_id: GUARD,
    work_date: '2026-07-01',
    status: 'day_off',
    time_in: null,
    time_out: null,
    hours_worked: null,
    source: 'soundoff',
    manually_edited_at: null,
    detachment_id: 'det-1',
    ...overrides,
  }
}

function so(overrides: Partial<DivergenceSoundoffInput>): DivergenceSoundoffInput {
  return { guard_id: GUARD, type: 'start', submitted_at: '2026-07-01T01:00:00Z', ...overrides }
}

describe('findDayoffDivergences', () => {
  it('(a) day_off cell + start same PHT date -> worked_but_dayoff_cell', () => {
    const cells = [cell({ id: 'c1', status: 'day_off', work_date: '2026-07-01' })]
    const soundoffs = [so({ type: 'start', submitted_at: '2026-07-01T01:00:00Z' })] // PHT 09:00 same day
    const result = findDayoffDivergences(cells, soundoffs)
    expect(result).toHaveLength(1)
    expect(result[0].kind).toBe('worked_but_dayoff_cell')
    expect(result[0].cell.id).toBe('c1')
  })

  it('(b) day_off cell + orphan end same date -> worked_but_dayoff_cell', () => {
    const cells = [cell({ id: 'c2', status: 'day_off', work_date: '2026-07-01' })]
    // Orphan end (no prior open start) — anchors to its own PHT date.
    const soundoffs = [so({ type: 'end', submitted_at: '2026-07-01T01:00:00Z' })]
    const result = findDayoffDivergences(cells, soundoffs)
    expect(result).toHaveLength(1)
    expect(result[0].kind).toBe('worked_but_dayoff_cell')
  })

  it('(c) day_off cell + end closing a PREVIOUS-day start (NS shift ending this morning) -> NOT a conflict', () => {
    const cells = [cell({ id: 'c3', status: 'day_off', work_date: '2026-07-01' })]
    const soundoffs = [
      // Start on PHT 2026-06-30 evening (13:00 UTC = 21:00 PHT).
      so({ type: 'start', submitted_at: '2026-06-30T13:00:00Z' }),
      // End on PHT 2026-07-01 morning (01:00 UTC = 09:00 PHT) — anchors back to the 06-30 start.
      so({ type: 'end', submitted_at: '2026-07-01T01:00:00Z' }),
    ]
    const result = findDayoffDivergences(cells, soundoffs)
    expect(result).toHaveLength(0)
  })

  it('(d) present cell + only a day_off soundoff that date -> dayoff_but_present_cell', () => {
    const cells = [cell({ id: 'c4', status: 'present', work_date: '2026-07-01', source: 'dar' })]
    const soundoffs = [so({ type: 'day_off', submitted_at: '2026-07-01T02:00:00Z' })]
    const result = findDayoffDivergences(cells, soundoffs)
    expect(result).toHaveLength(1)
    expect(result[0].kind).toBe('dayoff_but_present_cell')
  })

  it('(e) present cell + day_off soundoff + a later start same date (mechanism-2 override) -> NOT a conflict', () => {
    const cells = [cell({ id: 'c5', status: 'present', work_date: '2026-07-01', source: 'dar' })]
    const soundoffs = [
      so({ type: 'day_off', submitted_at: '2026-07-01T01:00:00Z' }),
      so({ type: 'start', submitted_at: '2026-07-01T03:00:00Z' }),
    ]
    const result = findDayoffDivergences(cells, soundoffs)
    expect(result).toHaveLength(0)
  })

  it('(f) manually_edited_at set -> skipped both directions', () => {
    const editedAt = '2026-07-01T05:00:00Z'
    const cells = [
      cell({ id: 'c6a', status: 'day_off', work_date: '2026-07-01', manually_edited_at: editedAt }),
      cell({ id: 'c6b', status: 'present', work_date: '2026-07-02', manually_edited_at: editedAt }),
    ]
    const soundoffs = [
      so({ type: 'start', submitted_at: '2026-07-01T01:00:00Z' }), // would make c6a a conflict
      so({ type: 'day_off', submitted_at: '2026-07-02T01:00:00Z' }), // would make c6b a conflict
    ]
    const result = findDayoffDivergences(cells, soundoffs)
    expect(result).toHaveLength(0)
  })

  it('(g) leave/absent cells are never flagged, even with contradicting soundoffs', () => {
    // 'holiday' was a third case here until 20260907220000 retired it.
    const cells = [
      cell({ id: 'c7', status: 'leave', work_date: '2026-07-01' }),
      cell({ id: 'c9', status: 'absent', work_date: '2026-07-01' }),
    ]
    const soundoffs = [
      so({ type: 'start', submitted_at: '2026-07-01T01:00:00Z' }),
      so({ type: 'day_off', submitted_at: '2026-07-01T01:30:00Z' }),
    ]
    const result = findDayoffDivergences(cells, soundoffs)
    expect(result).toHaveLength(0)
  })
})
