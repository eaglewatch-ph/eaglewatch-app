import { describe, it, expect } from 'vitest'
import type { LedgerSummary } from '@/lib/sa-payroll/duty-ledger'
import { dailyTotalsFromSummary } from '@/lib/sa-payroll/day-totals'
import { sliceLedgerForDay } from '@/lib/sa-payroll/day-fingerprint'

// Same fixture shape as day-fingerprint.test.ts: the 4th has a 600-min duty, a 90-min mcdo activity and a 60-min admin activity that STARTS 23:30 PHT
// (so it belongs to the 4th although it ends on the 5th); the 5th has a 600-min duty and a 60-min operation activity.
const SUMMARY = {
  duties: [
    { startAt: '2026-05-04T00:00:00+00:00', endAt: '2026-05-04T10:00:00+00:00', workDate: '2026-05-04', shift: 'DS', durationMins: 600, regularMins: 600, otMins: 0, activeMins: 90, idleMins: 0, idleGaps: [], coverupOverlapMins: 0, flags: [] },
    { startAt: '2026-05-05T00:00:00+00:00', endAt: '2026-05-05T10:00:00+00:00', workDate: '2026-05-05', shift: 'DS', durationMins: 600, regularMins: 600, otMins: 0, activeMins: 0, idleMins: 0, idleGaps: [], coverupOverlapMins: 0, flags: [] },
  ],
  openDuties: [], pairableOpenIdx: -1, dayOffs: [], coverUps: [],
  activities: [
    { bucket: 'mcdo', kind: 'inspection_sp', startAt: '2026-05-04T01:00:00.000Z', endAt: '2026-05-04T02:30:00.000Z', mins: 90, offDuty: false },
    { bucket: 'admin', kind: 'other_activity', startAt: '2026-05-04T15:30:00.000Z', endAt: '2026-05-04T16:30:00.000Z', mins: 60, offDuty: true },
    { bucket: 'operation', kind: 'incident', startAt: '2026-05-05T03:00:00.000Z', endAt: '2026-05-05T04:00:00.000Z', mins: 60, offDuty: false },
  ],
  totals: {},
} as unknown as LedgerSummary

describe('dailyTotalsFromSummary', () => {
  it('worked minutes = the day duty minutes; buckets = activities that START that PHT day', () => {
    expect(dailyTotalsFromSummary(SUMMARY, '2026-05-04')).toEqual({ workedMins: 600, mcdo: 90, operation: 0, admin: 60 })
    expect(dailyTotalsFromSummary(SUMMARY, '2026-05-05')).toEqual({ workedMins: 600, mcdo: 0, operation: 60, admin: 0 })
  })
  it('an empty day is zeros (a loaded empty day), never null', () => {
    expect(dailyTotalsFromSummary(SUMMARY, '2026-05-09')).toEqual({ workedMins: 0, mcdo: 0, operation: 0, admin: 0 })
  })
  it('is derived from the SAME slice the day fingerprint hashes (one source of truth)', () => {
    const t = sliceLedgerForDay(SUMMARY, '2026-05-04').totals
    expect(dailyTotalsFromSummary(SUMMARY, '2026-05-04')).toEqual({ workedMins: t.dutyMins, mcdo: t.bucketMins.mcdo, operation: t.bucketMins.operation, admin: t.bucketMins.admin })
  })
})
