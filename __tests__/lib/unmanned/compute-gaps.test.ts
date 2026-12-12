import { describe, it, expect } from 'vitest'
import { computeUnmannedGaps, expandDateRange, gapKey, type IdofRow } from '@/lib/unmanned/compute-gaps'

function mkIdof(overrides: Partial<IdofRow>): IdofRow {
  return {
    detachment_id: 'det1',
    request_type: 'increase',
    start_date: null,
    end_date: null,
    sun_ds_count: 0, mon_ds_count: 0, tue_ds_count: 0, wed_ds_count: 0,
    thu_ds_count: 0, fri_ds_count: 0, sat_ds_count: 0,
    sun_ns_count: 0, mon_ns_count: 0, tue_ns_count: 0, wed_ns_count: 0,
    thu_ns_count: 0, fri_ns_count: 0, sat_ns_count: 0,
    ...overrides,
  }
}

describe('expandDateRange', () => {
  it('returns inclusive single-day range', () => {
    expect(expandDateRange('2026-05-19', '2026-05-19')).toEqual(['2026-05-19'])
  })
  it('returns inclusive multi-day range', () => {
    expect(expandDateRange('2026-05-19', '2026-05-21')).toEqual(['2026-05-19', '2026-05-20', '2026-05-21'])
  })
})

describe('gapKey', () => {
  it('encodes (det, date, shift) deterministically', () => {
    expect(gapKey('det1', '2026-05-19', 'DS')).toBe('det1|2026-05-19|DS')
  })
})

describe('computeUnmannedGaps', () => {
  it('emits a gap when authorized > present (DS)', () => {
    // 2026-05-19 is a Tuesday → tue_ds_count is the column used
    const gaps = computeUnmannedGaps({
      visibleDetachmentIds: ['det1'],
      idofs: [mkIdof({ tue_ds_count: 3 })],
      presentByKey: new Map([['det1|2026-05-19|DS', 2]]),
      dates: ['2026-05-19'],
    })
    expect(gaps).toEqual([{ detachmentId: 'det1', workDate: '2026-05-19', shift: 'DS', expectedCount: 3, actualCount: 2 }])
  })

  it('emits no gap when present >= authorized', () => {
    const gaps = computeUnmannedGaps({
      visibleDetachmentIds: ['det1'],
      idofs: [mkIdof({ tue_ds_count: 2 })],
      presentByKey: new Map([['det1|2026-05-19|DS', 2]]),
      dates: ['2026-05-19'],
    })
    expect(gaps).toEqual([])
  })

  it('emits a gap when present is zero and authorized > 0', () => {
    const gaps = computeUnmannedGaps({
      visibleDetachmentIds: ['det1'],
      idofs: [mkIdof({ tue_ns_count: 1 })],
      presentByKey: new Map(),
      dates: ['2026-05-19'],
    })
    expect(gaps).toEqual([{ detachmentId: 'det1', workDate: '2026-05-19', shift: 'NS', expectedCount: 1, actualCount: 0 }])
  })

  it('skips IDOF rows outside the start/end window', () => {
    const gaps = computeUnmannedGaps({
      visibleDetachmentIds: ['det1'],
      idofs: [
        mkIdof({ tue_ds_count: 3, start_date: '2026-06-01', end_date: null }),  // future
      ],
      presentByKey: new Map(),
      dates: ['2026-05-19'],
    })
    expect(gaps).toEqual([])
  })

  it('sums increase + decrease IDOFs into a net authorized count', () => {
    const gaps = computeUnmannedGaps({
      visibleDetachmentIds: ['det1'],
      idofs: [
        mkIdof({ tue_ds_count: 5 }),
        mkIdof({ tue_ds_count: 2, request_type: 'decrease' }),
      ],
      presentByKey: new Map([['det1|2026-05-19|DS', 2]]),
      dates: ['2026-05-19'],
    })
    // net authorized 5 - 2 = 3; present 2 → gap of 1
    expect(gaps).toEqual([{ detachmentId: 'det1', workDate: '2026-05-19', shift: 'DS', expectedCount: 3, actualCount: 2 }])
  })

  it('clamps negative net authorized to zero (decrease over-rides increase)', () => {
    const gaps = computeUnmannedGaps({
      visibleDetachmentIds: ['det1'],
      idofs: [
        mkIdof({ tue_ds_count: 1 }),
        mkIdof({ tue_ds_count: 5, request_type: 'decrease' }),
      ],
      presentByKey: new Map(),
      dates: ['2026-05-19'],
    })
    // net 1-5 = -4 → clamped to 0 → no gap
    expect(gaps).toEqual([])
  })

  it('filters out IDOF rows whose detachment is not in visibleDetachmentIds', () => {
    const gaps = computeUnmannedGaps({
      visibleDetachmentIds: ['det1'],  // det2 not visible
      idofs: [mkIdof({ detachment_id: 'det2', tue_ds_count: 5 })],
      presentByKey: new Map(),
      dates: ['2026-05-19'],
    })
    expect(gaps).toEqual([])
  })

  it('emits gaps across multiple dates and shifts', () => {
    const gaps = computeUnmannedGaps({
      visibleDetachmentIds: ['det1'],
      idofs: [
        mkIdof({ tue_ds_count: 2, tue_ns_count: 1, wed_ds_count: 1 }),
      ],
      presentByKey: new Map([
        ['det1|2026-05-19|DS', 1],   // Tue DS gap of 1
        // Tue NS: no present → gap of 1
        ['det1|2026-05-20|DS', 1],   // Wed DS: present matches → no gap
      ]),
      dates: ['2026-05-19', '2026-05-20'],
    })
    expect(gaps).toEqual([
      { detachmentId: 'det1', workDate: '2026-05-19', shift: 'DS', expectedCount: 2, actualCount: 1 },
      { detachmentId: 'det1', workDate: '2026-05-19', shift: 'NS', expectedCount: 1, actualCount: 0 },
    ])
  })
})

// ── saved-count stand-in rows (CLAUDE.md invariant #3): the loader appends countLedgerForStore's stand-in ──
import { countLedgerForStore } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import type { IdofEntry } from '@/types/master-lists'
import type { IdofRow as GapIdofRow } from '@/lib/unmanned/compute-gaps'
import { computeUnmannedGaps as computeGaps } from '@/lib/unmanned/compute-gaps'

describe('computeUnmannedGaps with a saved-count stand-in', () => {
  const MON = '2026-11-16'
  const DOW = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
  const perm = (ds: number) => ({
    id: 'p1', detachment_id: 'd1', request_type: 'increase', post_type: 'permanent', start_date: '2020-01-01', end_date: null,
    ...Object.fromEntries(DOW.flatMap((d) => [[`${d}_ds_count`, ds], [`${d}_ns_count`, 0]])),
  }) as unknown as IdofEntry
  const gaps = (rows: IdofEntry[]) =>
    computeGaps({ visibleDetachmentIds: ['d1'], idofs: rows as unknown as GapIdofRow[], presentByKey: new Map(), dates: [MON] })

  // Catches (#2336): an unmanned post at a saved-count store (no IDOF rows) never filed as a gap.
  it('a saved-count store with 1 DS required and nobody on duty yields a DS gap', () => {
    const rows = countLedgerForStore([], { id: 'd1', ds_count: 1, ns_count: 0, status: 'operational', start_date: null }, false)
    expect(gaps(rows)).toEqual([{ detachmentId: 'd1', workDate: MON, shift: 'DS', expectedCount: 1, actualCount: 0 }])
  })

  // Catches (#2386): a store created mid-window (saved ds=1, no IDOF, nobody on duty) getting gap rows for days before it started.
  it("no gap rows before a saved-count store's start date", () => {
    const rows = countLedgerForStore([], { id: 'd1', ds_count: 1, ns_count: 0, status: 'operational', start_date: '2026-11-18' }, false)
    const out = computeGaps({ visibleDetachmentIds: ['d1'], idofs: rows as unknown as GapIdofRow[], presentByKey: new Map(), dates: [MON, '2026-11-17', '2026-11-18', '2026-11-19'] })
    expect(out.map((g) => g.workDate)).toEqual(['2026-11-18', '2026-11-19'])
  })

  // Catches: a covered store's stale saved count (3) adding gaps beyond what its ledger (1 DS) requires.
  it("a covered store's stale saved count yields no extra gap", () => {
    const rows = countLedgerForStore([perm(1)], { id: 'd1', ds_count: 3, ns_count: 0, status: 'operational', start_date: null }, true)
    expect(gaps(rows)).toEqual([{ detachmentId: 'd1', workDate: MON, shift: 'DS', expectedCount: 1, actualCount: 0 }])
  })
})
