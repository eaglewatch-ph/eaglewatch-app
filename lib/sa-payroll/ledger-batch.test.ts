// lib/sa-payroll/ledger-batch.test.ts
//
// The queue's provisional "N open duties" badge and the SA's Submit gate must
// agree — the gate (loadSaPayrollLedger) fetches each period's own ±1-day
// window, while the batch loader fetches ONE union window across every pair.
// Totals are window-insensitive (the engine clips to inPeriod), but sound-off
// PAIRING is a stateful sequential scan that runs BEFORE that clip, so the two
// window shapes can score openDuties differently. Found on production data:
// a draft whose badge said 0 while Submit refused with 1 incomplete duty.
// `sliceBatchRowsToPairWindow` closes the gap by clipping each pair's rows back
// to the gate's own window; this test pins the exact divergence shape.

import { describe, it, expect } from 'vitest'
import { buildDutyLedger } from './duty-ledger'
import { normalizeSoundoffRows } from './ledger-loader'
import { sliceBatchRowsToPairWindow, type SaBatchRows } from './ledger-batch'
import { phtDayBoundsUtc } from '@/lib/datetime/pht'

const SETTINGS = { regularDutyHours: 12, pointEventCreditMins: 60, idleMinGapMins: 0 }

// Period 2026-05-16 → 2026-05-31. The gate's fetch window starts at
// 2026-05-15T00:00:00Z (= 05-15 08:00 PHT).
const PAIR = { saId: 'sa1', periodStart: '2026-05-16', periodEnd: '2026-05-31' }

// The divergence shape: a duty STARTS in the sliver of PHT 05-15 that falls
// before the gate's 00:00Z fetch bound, and ENDS inside the period (workDate
// 05-16). A union window that reaches further back sees the start and pairs
// the end away (duty attributed to 05-15 — out of period, invisible); the
// gate's narrower window never sees the start, so the end is an in-period
// orphan and Submit is blocked.
const so = (id: string, submitted_at: string, type: 'start' | 'end') => ({
  id, sa_id: 'sa1', submitted_at, type, status: 'on_duty', shift: 'NS',
})
const UNION_ROWS: SaBatchRows = {
  soundoffs: [
    so('s1', '2026-05-14T18:30:00Z', 'start'), // 05-15 02:30 PHT — before the gate window
    so('e1', '2026-05-15T17:00:00Z', 'end'),   // 05-16 01:00 PHT — in period, 22.5h later
  ],
  sp: [], det: [], other: [], incidents: [], coverups: [],
}

/** What the Submit gate computes: rows fetched with the period's own bounds. */
function gateOpenDuties(): number {
  const startMs = Date.parse('2026-05-15T00:00:00Z')
  const endMs = Date.parse('2026-06-02T00:00:00Z')
  const rows = UNION_ROWS.soundoffs.filter((r) => {
    const t = Date.parse(r.submitted_at)
    return t >= startMs && t < endMs
  })
  return buildDutyLedger({
    periodStart: PAIR.periodStart, periodEnd: PAIR.periodEnd,
    soundoffs: normalizeSoundoffRows(rows), activities: [], coverups: [],
    settings: SETTINGS,
  }).totals.openDutyCount
}

describe('sliceBatchRowsToPairWindow', () => {
  it('reproduces the divergence: the unclipped union window disagrees with the gate', () => {
    // Document WHY the clip exists — without it the badge reads 0 on a draft
    // the SA cannot submit. If this ever starts agreeing, the engine changed
    // and the clip may be reconsidered.
    const unclipped = buildDutyLedger({
      periodStart: PAIR.periodStart, periodEnd: PAIR.periodEnd,
      soundoffs: normalizeSoundoffRows(UNION_ROWS.soundoffs), activities: [], coverups: [],
      settings: SETTINGS,
    })
    expect(unclipped.totals.openDutyCount).toBe(0)
    expect(gateOpenDuties()).toBe(1)
  })

  it('clipped rows agree with the Submit gate', () => {
    const clipped = sliceBatchRowsToPairWindow(UNION_ROWS, PAIR)
    const summary = buildDutyLedger({
      periodStart: PAIR.periodStart, periodEnd: PAIR.periodEnd,
      soundoffs: normalizeSoundoffRows(clipped.soundoffs), activities: [], coverups: [],
      settings: SETTINGS,
    })
    expect(summary.totals.openDutyCount).toBe(gateOpenDuties())
    expect(summary.totals.openDutyCount).toBe(1)
  })

  it('keeps a boundary timestamp that PostgREST .gte() would return', () => {
    // PostgREST rows come back "+00:00"-suffixed; the bound literals are
    // Z-suffixed. String comparison would drop an exact-boundary row that the
    // gate's .gte() fetch includes — the clip must compare epochs.
    const rows: SaBatchRows = {
      ...UNION_ROWS,
      soundoffs: [so('b1', '2026-05-15T00:00:00+00:00', 'start')],
    }
    expect(sliceBatchRowsToPairWindow(rows, PAIR).soundoffs).toHaveLength(1)
  })

  it('clips date-keyed rows to the ±1-day date window', () => {
    const rows: SaBatchRows = {
      soundoffs: [], sp: [], det: [], incidents: [],
      other: [
        { id: 'o1', sa_id: 'sa1', activity_date: '2026-05-15' }, // in (−1 day)
        { id: 'o2', sa_id: 'sa1', activity_date: '2026-05-13' }, // out
        { id: 'o3', sa_id: 'sa1', activity_date: '2026-06-01' }, // in (+1 day)
        { id: 'o4', sa_id: 'sa1', activity_date: '2026-06-02' }, // out
      ],
      coverups: [
        { id: 'c1', guard_id: 'sa1', work_date: '2026-05-14' }, // out
        { id: 'c2', guard_id: 'sa1', work_date: '2026-05-16' }, // in
      ],
    }
    const clipped = sliceBatchRowsToPairWindow(rows, PAIR)
    expect(clipped.other.map((r) => r.id)).toEqual(['o1', 'o3'])
    expect(clipped.coverups.map((r) => r.id)).toEqual(['c2'])
  })
})

// Why the four naive-Z bounds in ledger-batch.ts / ledger-loader.ts carry a
// day-bounds-ok marker instead of phtDayBoundsUtc: the ±1-day pad is a strict
// superset of the Manila period window, and pairing needs the rows OUTSIDE it.
describe('pad ⊇ Manila period window (day-bounds-ok, not phtDayBoundsUtc)', () => {
  const firstIso = phtDayBoundsUtc(PAIR.periodStart).gteUtc // 2026-05-15T16:00:00.000Z
  const lastIso = phtDayBoundsUtc(PAIR.periodEnd).lteUtc    // 2026-05-31T15:59:59.999Z
  const empty = { sp: [], det: [], other: [], incidents: [], coverups: [] }
  const openDuties = (rows: SaBatchRows['soundoffs']) =>
    buildDutyLedger({
      periodStart: PAIR.periodStart, periodEnd: PAIR.periodEnd,
      soundoffs: normalizeSoundoffRows(rows), activities: [], coverups: [],
      settings: SETTINGS,
    }).totals.openDutyCount

  it('keeps rows at the exact Manila edges and at 00:30 / 23:30 PHT', () => {
    const rows: SaBatchRows = {
      ...empty,
      soundoffs: [
        so('a', firstIso, 'start'),
        so('b', '2026-05-15T16:30:00Z', 'end'),   // 00:30 PHT first day
        so('c', '2026-05-31T15:30:00Z', 'start'), // 23:30 PHT last day
        so('d', lastIso, 'end'),
      ],
    }
    expect(sliceBatchRowsToPairWindow(rows, PAIR).soundoffs.map((r) => r.id)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('pairs an overnight duty that started the Manila evening before the period', () => {
    const start = so('s', '2026-05-15T14:00:00Z', 'start') // 22:00 PHT 05-15, before the period
    const end = so('e', '2026-05-15T17:00:00Z', 'end')     // 01:00 PHT 05-16, in period
    const clipped = sliceBatchRowsToPairWindow({ ...empty, soundoffs: [start, end] }, PAIR)
    expect(openDuties(clipped.soundoffs)).toBe(0)
    // A Manila-only window (>= 05-15T16:00Z) drops the start and orphans the
    // end — Submit would refuse a duty the SA completed.
    expect(openDuties([start, end].filter((r) => Date.parse(r.submitted_at) >= Date.parse(firstIso)))).toBe(1)
  })

  it('keeps the post-period end of an overnight duty started on the last day', () => {
    const rows: SaBatchRows = {
      ...empty,
      soundoffs: [so('s', '2026-05-31T15:30:00Z', 'start'), so('e', '2026-06-01T02:00:00Z', 'end')],
    }
    const clipped = sliceBatchRowsToPairWindow(rows, PAIR)
    expect(clipped.soundoffs).toHaveLength(2)
    expect(openDuties(clipped.soundoffs)).toBe(0)
    expect(openDuties(rows.soundoffs.filter((r) => Date.parse(r.submitted_at) <= Date.parse(lastIso)))).toBe(1)
  })
})
