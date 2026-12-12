// lib/soundoff/__tests__/ps-det-inspections.test.ts
import { describe, it, expect } from 'vitest'
import { scopePsDetInspections } from '../ps-det-inspections'

// Records the filter chain so the list and the count can be shown to scope identically.
function fakeQuery() {
  const calls: string[] = []
  const q = {
    is(col: string, v: null) { calls.push(`is:${col}:${v}`); return q },
    eq(col: string, v: string) { calls.push(`eq:${col}:${v}`); return q },
  }
  return { q, calls }
}

describe('scopePsDetInspections', () => {
  it('an SA sees only their own non-deleted rows', () => {
    const { q, calls } = fakeQuery()
    scopePsDetInspections(q, { userId: 'u1', isElevated: false })
    expect(calls).toEqual(['is:deleted_at:null', 'eq:submitted_by:u1'])
  })
  it('an admin sees every non-deleted row', () => {
    const { q, calls } = fakeQuery()
    scopePsDetInspections(q, { userId: 'u1', isElevated: true })
    expect(calls).toEqual(['is:deleted_at:null'])
  })
})

import { matchesPhtDateRange } from '../ps-det-inspections'

describe('matchesPhtDateRange', () => {
  const lateUtc = '2026-05-06T17:00:00Z' // 01:00 PHT on May 7
  it('filters on the Manila day', () => {
    expect(matchesPhtDateRange(lateUtc, '2026-05-07', '2026-05-07')).toBe(true)
    expect(matchesPhtDateRange(lateUtc, '2026-05-06', '2026-05-06')).toBe(false)
  })
  it('an empty bound is open', () => {
    expect(matchesPhtDateRange(lateUtc, '', '')).toBe(true)
    expect(matchesPhtDateRange(lateUtc, '2026-05-08', '')).toBe(false)
    expect(matchesPhtDateRange(lateUtc, '', '2026-05-06')).toBe(false)
  })
})

import { detachmentFilterOptions } from '../ps-det-inspections'

describe('detachmentFilterOptions', () => {
  const row = (detachment_id: string | null, name?: string) => ({
    detachment_id,
    detachments: name === undefined ? null : { name },
  })
  it('lists the sites that appear in the rows even when no operational site exists', () => {
    // prod: 0 operational Planet Sports sites, 10 rows at terminated / single_post sites
    expect(detachmentFilterOptions([], [row('d2', 'Foot Locker'), row('d1', 'Converse'), row('d2', 'Foot Locker')])).toEqual([
      { id: 'd1', name: 'Converse' },
      { id: 'd2', name: 'Foot Locker' },
    ])
  })
  it('unions operational sites with row sites, de-duplicated by id, sorted by name', () => {
    expect(
      detachmentFilterOptions(
        [{ id: 'd3', name: 'Zebra' }, { id: 'd1', name: 'Converse' }],
        [row('d1', 'Converse (old name)'), row('d2', 'Foot Locker')],
      ),
    ).toEqual([
      { id: 'd1', name: 'Converse' },
      { id: 'd2', name: 'Foot Locker' },
      { id: 'd3', name: 'Zebra' },
    ])
  })
  it('skips rows without a site id and labels a site whose embed is missing as Unknown site', () => {
    expect(detachmentFilterOptions([], [row(null, 'Ghost'), row('d9')])).toEqual([{ id: 'd9', name: 'Unknown site' }])
  })
})
