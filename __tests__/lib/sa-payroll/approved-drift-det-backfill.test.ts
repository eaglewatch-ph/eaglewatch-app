// What the det visit-date backfill does to the approval / drift machinery (plan D8): pure judges only, fixtures named after the classes of
// docs/superpowers/plans/2026-11-17-det-backfill-dmc-inventory.sql. Det rows were never in any stored fingerprint, so a newly dated row
// makes the CURRENT ledger differ from the stored one.
import { describe, it, expect } from 'vitest'
import type { LedgerSummary } from '@/lib/sa-payroll/duty-ledger'
import { judgeDrift } from '@/lib/sa-payroll/approved-drift'
import { judgeApproval, type DmcForCheck } from '@/lib/sa-payroll/approval-check'
import { classifyApproverTicks, changedDaysOf, type DayTickRow } from '@/lib/sa-payroll/approved-day-drift'
import { DAY_FINGERPRINT_VERSION, fingerprintDay } from '@/lib/sa-payroll/day-fingerprint'
import { buildDayVisits, type DayRows } from '@/lib/sa-payroll/day-data'
import { LEDGER_FINGERPRINT_VERSION } from '@/lib/sa-payroll/ledger-fingerprint'

const SUMMARY = { duties: [], openDuties: [], pairableOpenIdx: -1, dayOffs: [], coverUps: [], activities: [], totals: {} } as unknown as LedgerSummary
const empty: DayRows = { sp: [], spPs: [], det: [], detPs: [], other: [], incidents: [], soundoffs: [] }
const P = { periodStart: '2026-05-01', periodEnd: '2026-05-15' }
const FP_OLD = 'a'.repeat(64), FP_NEW = 'b'.repeat(64)

const dmc = (over: Partial<DmcForCheck & { approved_fingerprint: string | null }> = {}) => ({
  id: 'dmc-1', sa_id: 'sa-1', source_fingerprint: FP_OLD, approved_fingerprint: FP_OLD, fingerprint_version: LEDGER_FINGERPRINT_VERSION,
  total_mcdo_hours: '2.00', total_operation_hours: '0.00', total_admin_hours: '0.00', period_start: P.periodStart, period_end: P.periodEnd, ...over,
})
// The ledger after the backfill: one more hour of McDo work (the newly dated det visit).
const ledgerAfter = (fingerprint: string) => ({
  saId: 'sa-1', periodStart: P.periodStart, periodEnd: P.periodEnd, fingerprint,
  summary: { totals: { bucketMins: { mcdo: 180, operation: 0, admin: 0 } } },
}) as never

const det = { id: 'det-1', sa_id: 'sa-1', visit_date: '2026-05-04', end_date: '2026-05-04', time_in: '10:00:00', time_out: '11:00:00', time_spent_mins: 60, detachment_id: 'd1', detachments: { name: 'D1' } }
const withDet = buildDayVisits({ ...empty, det: [det] }, P.periodStart, P.periodEnd)
const withoutDet = buildDayVisits(empty, P.periodStart, P.periodEnd)
const tick = (day: string, over: Partial<DayTickRow> = {}): DayTickRow => ({
  dmc_id: 'dmc-1', work_date: day, reviewed_by: 'boss', day_fingerprint: fingerprintDay(SUMMARY, withoutDet.get(day) ?? [], day),
  day_fingerprint_version: DAY_FINGERPRINT_VERSION, ...over,
})

describe('approved: ledger warning (current fingerprint)', () => {
  it('an approved payroll whose ledger now holds the det visit is drifted, with stored and current hours', () => {
    expect(judgeDrift(dmc(), ledgerAfter(FP_NEW))).toEqual({ kind: 'drifted', storedHours: 2, currentHours: 3 })
  })
})

describe('approved: NO WARNING (legacy fingerprint)', () => {
  it('a missing approved_fingerprint or fingerprint_version 0 is legacy: no warning even though the ledger changed', () => {
    expect(judgeDrift(dmc({ approved_fingerprint: null }), ledgerAfter(FP_NEW))).toEqual({ kind: 'legacy' })
    expect(judgeDrift(dmc({ fingerprint_version: 0 }), ledgerAfter(FP_NEW))).toEqual({ kind: 'legacy' })
  })
})

describe('approved: ledger + day warning / ledger warning only (approver ticks)', () => {
  const period = { ...P, reviewerId: 'boss' as string | null }
  it('current approver ticks are checked, and the day holding the det visit is flagged as changed', () => {
    const c = classifyApproverTicks({ ...period, ticks: [tick('2026-05-04'), tick('2026-05-06')] })
    expect(c.kind).toBe('check')
    if (c.kind !== 'check') return
    expect(changedDaysOf(c.ticks, SUMMARY, withDet)).toEqual(['2026-05-04'])
  })
  it('a removed approver is unverifiable (approver_removed)', () => {
    expect(classifyApproverTicks({ ...period, reviewerId: null, ticks: [tick('2026-05-04')] })).toEqual({ kind: 'unverifiable', reason: 'approver_removed' })
  })
  it('ticks by another admin only are unverifiable (no_approver_ticks)', () => {
    expect(classifyApproverTicks({ ...period, ticks: [tick('2026-05-04', { reviewed_by: 'someone-else' })] })).toEqual({ kind: 'unverifiable', reason: 'no_approver_ticks' })
  })
  it('old-version ticks and no ticks at all are legacy (no day warning)', () => {
    expect(classifyApproverTicks({ ...period, ticks: [tick('2026-05-04', { day_fingerprint_version: DAY_FINGERPRINT_VERSION - 1 })] })).toEqual({ kind: 'legacy' })
    expect(classifyApproverTicks({ ...period, ticks: [] })).toEqual({ kind: 'legacy' })
  })
})

describe('submitted: approve will be refused, send back', () => {
  it('a pending submitted DMC whose ledger now includes the det activity is judged changed', () => {
    expect(judgeApproval(dmc(), ledgerAfter(FP_NEW))).toEqual({ kind: 'changed', storedHours: 2, currentHours: 3 })
  })
})
