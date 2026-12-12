// The pure judge and the batched loaders behind the day-level post-approval drift check. The scan that wires them to the
// ledger half is covered in approved-drift.test.ts.
import { describe, it, expect, vi } from 'vitest'
import { memorySupabase } from './helpers/memory-supabase'
import type { LedgerSummary } from '@/lib/sa-payroll/duty-ledger'
import { DAY_FINGERPRINT_VERSION, fingerprintDay } from '@/lib/sa-payroll/day-fingerprint'
import { buildDayVisits, type DayRows } from '@/lib/sa-payroll/day-data'
import {
  classifyApproverTicks, judgeDayDrift, dayFetchBoundsFor, loadApprovedDayTicks, loadDayRowsBySa, DAY_LOAD_CONCURRENCY, type DayTickRow,
} from '@/lib/sa-payroll/approved-day-drift'

const SUMMARY = { duties: [], openDuties: [], pairableOpenIdx: -1, dayOffs: [], coverUps: [], activities: [], totals: {} } as unknown as LedgerSummary
const P = { periodStart: '2026-11-01', periodEnd: '2026-11-15' }
const empty: DayRows = { sp: [], spPs: [], det: [], detPs: [], other: [], incidents: [], soundoffs: [] }
const sp = (id: string, submitted_at: string, finding: string) =>
  ({ id, sa_id: 'sa-1', submitted_at, time_spent_mins: 30, store_id: 'd1', detachments: { name: 'McDo A' }, rm_mic_concerns: finding })
const byDayWith = (finding: string) => buildDayVisits({ ...empty, sp: [sp('v-nov3', '2026-11-03T02:00:00Z', finding), sp('v-nov5', '2026-11-05T02:00:00Z', 'steady')] }, P.periodStart, P.periodEnd)
const NOV3 = '2026-11-03', NOV5 = '2026-11-05'
const tick = (day: string, byDay: ReturnType<typeof byDayWith>, over: Partial<DayTickRow> = {}): DayTickRow => ({
  dmc_id: 'dmc-1', work_date: day, reviewed_by: 'boss', day_fingerprint: fingerprintDay(SUMMARY, byDay.get(day) ?? [], day),
  day_fingerprint_version: DAY_FINGERPRINT_VERSION, ...over,
})
const judge = (ticks: DayTickRow[], now = byDayWith('old'), reviewerId: string | null = 'boss') =>
  judgeDayDrift({ reviewerId, ...P, ticks, summary: SUMMARY, byDay: now })

describe('judgeDayDrift', () => {
  const ticked = byDayWith('old')
  it('(a) every approver tick still matches -> ok', () => {
    expect(judge([tick(NOV3, ticked), tick(NOV5, ticked)])).toEqual({ kind: 'ok' })
  })
  it('(b) a finding changed on Nov 3 (no hours move) -> changed, only that day', () => {
    expect(judge([tick(NOV3, ticked), tick(NOV5, ticked)], byDayWith('NEW finding'))).toEqual({ kind: 'changed', days: [NOV3] })
  })
  it('a store RENAME after approval (same store_id, new detachments.name) is no day drift; a re-pointed store_id is', () => {
    const renamed = buildDayVisits({ ...empty, sp: [
      { ...sp('v-nov3', '2026-11-03T02:00:00Z', 'old'), detachments: { name: 'McDo A (renamed)' } },
      sp('v-nov5', '2026-11-05T02:00:00Z', 'steady'),
    ] }, P.periodStart, P.periodEnd)
    expect(judge([tick(NOV3, ticked), tick(NOV5, ticked)], renamed)).toEqual({ kind: 'ok' })
    const repointed = buildDayVisits({ ...empty, sp: [
      { ...sp('v-nov3', '2026-11-03T02:00:00Z', 'old'), store_id: 'd2' },
      sp('v-nov5', '2026-11-05T02:00:00Z', 'steady'),
    ] }, P.periodStart, P.periodEnd)
    expect(judge([tick(NOV3, ticked), tick(NOV5, ticked)], repointed)).toEqual({ kind: 'changed', days: [NOV3] })
  })
  it('changed days come back ascending whatever order the ticks arrived in', () => {
    const now = buildDayVisits({ ...empty, sp: [sp('a', '2026-11-03T02:00:00Z', 'x'), sp('b', '2026-11-05T02:00:00Z', 'y')] }, P.periodStart, P.periodEnd)
    expect(judge([tick(NOV5, ticked), tick(NOV3, ticked)], now)).toEqual({ kind: 'changed', days: [NOV3, NOV5] })
  })
  it('a day that LOST all its visits is changed too (empty vs ticked content)', () => {
    expect(judge([tick(NOV3, ticked)], new Map())).toEqual({ kind: 'changed', days: [NOV3] })
  })
  it("(c) only another admin's ticks -> unverifiable (no_approver_ticks); they never count", () => {
    expect(judge([tick(NOV3, ticked, { reviewed_by: 'someone-else' })])).toEqual({ kind: 'unverifiable', reason: 'no_approver_ticks' })
  })
  it('another admin\'s DIFFERING tick next to the approver\'s matching one cannot make the day look changed', () => {
    expect(judge([tick(NOV3, ticked), tick(NOV3, ticked, { reviewed_by: 'other', day_fingerprint: '0'.repeat(64) })])).toEqual({ kind: 'ok' })
  })
  it('(d) reviewer_id NULL with ticks present -> unverifiable (approver_removed); the approver is NEVER inferred from the tick rows', () => {
    expect(judge([tick(NOV3, ticked)], byDayWith('NEW finding'), null)).toEqual({ kind: 'unverifiable', reason: 'approver_removed' })
  })
  it('(e) no tick rows at all -> legacy (approved before the day rule), also when reviewer_id is null', () => {
    expect(judge([])).toEqual({ kind: 'legacy' })
    expect(judge([], byDayWith('old'), null)).toEqual({ kind: 'legacy' })
  })
  it('(f) a tick of an older day_fingerprint_version is skipped (never drift); the others are still judged', () => {
    const old = tick(NOV3, ticked, { day_fingerprint_version: DAY_FINGERPRINT_VERSION - 1, day_fingerprint: '0'.repeat(64) })
    expect(judge([old, tick(NOV5, ticked)], byDayWith('NEW finding'))).toEqual({ kind: 'ok' })
    expect(judge([old, tick(NOV5, ticked)], new Map([[NOV5, []]]))).toEqual({ kind: 'changed', days: [NOV5] })
    expect(judge([old])).toEqual({ kind: 'legacy' })                         // nothing left to check
  })
  it('(g) a ticked day outside the period is ignored', () => {
    const stray = tick('2026-12-01', ticked, { day_fingerprint: '0'.repeat(64) })
    expect(judge([stray, tick(NOV3, ticked)])).toEqual({ kind: 'ok' })
    expect(judge([stray])).toEqual({ kind: 'legacy' })
  })
  it('classifyApproverTicks keeps only the approver\'s current-version in-period ticks', () => {
    const keep = tick(NOV3, ticked)
    const r = classifyApproverTicks({ reviewerId: 'boss', ...P, ticks: [keep, tick(NOV5, ticked, { reviewed_by: 'o' }), tick('2026-10-30', ticked)] })
    expect(r).toEqual({ kind: 'check', ticks: [keep] })
  })
})

describe('dayFetchBoundsFor: the union of one SA\'s DMC fetch windows', () => {
  it('min start / max end of the per-period saFetchBounds', () => {
    expect(dayFetchBoundsFor([P, { periodStart: '2026-11-16', periodEnd: '2026-11-30' }])).toEqual({
      fetchStartDate: '2026-10-31', fetchEndDate: '2026-12-01', startIso: '2026-10-31T00:00:00Z', endIso: '2026-12-02T00:00:00Z',
    })
  })
  it('order of the windows does not matter, and a single window is its own saFetchBounds', () => {
    const b = dayFetchBoundsFor([{ periodStart: '2026-11-16', periodEnd: '2026-11-30' }, P])
    expect(b.startIso).toBe('2026-10-31T00:00:00Z')
    expect(dayFetchBoundsFor([P])).toEqual({ fetchStartDate: '2026-10-31', fetchEndDate: '2026-11-16', startIso: '2026-10-31T00:00:00Z', endIso: '2026-11-17T00:00:00Z' })
  })
})

describe('loadApprovedDayTicks', () => {
  const row = (i: number, over: Record<string, unknown> = {}) => ({
    id: `r${i}`, dmc_id: 'dmc-1', work_date: '2026-11-03', reviewed_by: `rev-${String(i).padStart(5, '0')}`, day_fingerprint: 'f'.repeat(64), day_fingerprint_version: 1, ...over,
  })
  it('groups rows per DMC, empty list for a DMC with none, and no read at all for no ids', async () => {
    const m = memorySupabase({ sa_payroll_day_reviews: [row(1), row(2, { dmc_id: 'dmc-2' })] })
    const got = await loadApprovedDayTicks(m.client, ['dmc-1', 'dmc-2', 'dmc-3'])
    expect([...got.keys()].sort()).toEqual(['dmc-1', 'dmc-2', 'dmc-3'])
    expect(got.get('dmc-1')).toHaveLength(1)
    expect(got.get('dmc-3')).toEqual([])
    const none = memorySupabase({})
    expect((await loadApprovedDayTicks(none.client, [])).size).toBe(0)
    expect(none.calls).toEqual([])
  })
  it('pages past the 1000-row ceiling with the stable (dmc_id, work_date, reviewed_by) order', async () => {
    const rows = Array.from({ length: 1100 }, (_, i) => row(i))
    const m = memorySupabase({ sa_payroll_day_reviews: rows })
    const got = await loadApprovedDayTicks(m.client, ['dmc-1'])
    expect(got.get('dmc-1')).toHaveLength(1100)
    expect(new Set(got.get('dmc-1')!.map((r) => r.reviewed_by)).size).toBe(1100)
    expect(m.calls.filter((c) => c.table === 'sa_payroll_day_reviews').map((c) => c.range)).toEqual([[0, 999], [1000, 1999]])
  })
  it('a failed page throws (never a short list)', async () => {
    const rows = Array.from({ length: 1100 }, (_, i) => row(i))
    const m = memorySupabase({ sa_payroll_day_reviews: rows }, { fail: [{ table: 'sa_payroll_day_reviews', when: (f) => f.range?.[0] === 1000 }] })
    await expect(loadApprovedDayTicks(m.client, ['dmc-1'])).rejects.toThrow()
  })
})

describe('loadDayRowsBySa', () => {
  const bounds = dayFetchBoundsFor([P])
  it('one fetchDayRows per SA, at most DAY_LOAD_CONCURRENCY at a time (4)', async () => {
    expect(DAY_LOAD_CONCURRENCY).toBe(4)
    let live = 0, peak = 0
    const fetchRows = vi.fn(async () => { live += 1; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 5)); live -= 1; return { ok: true as const, rows: empty } })
    const sas = Array.from({ length: 9 }, (_, i) => [`sa-${i}`, bounds] as const)
    const r = await loadDayRowsBySa({} as never, new Map(sas), fetchRows)
    expect(r.ok && r.rowsBySa.size).toBe(9)
    expect(fetchRows).toHaveBeenCalledTimes(9)
    expect(peak).toBe(4)
  })
  it('a failed load for one SA fails the whole batch (and a throw does too)', async () => {
    const bad = vi.fn(async (_a: unknown, saId: string) => (saId === 'sa-2' ? { ok: false as const } : { ok: true as const, rows: empty }))
    expect(await loadDayRowsBySa({} as never, new Map(['sa-1', 'sa-2', 'sa-3'].map((s) => [s, bounds] as const)), bad)).toEqual({ ok: false })
    const boom = vi.fn(async () => { throw new Error('x') })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try { expect(await loadDayRowsBySa({} as never, new Map([['sa-1', bounds]]), boom)).toEqual({ ok: false }) } finally { spy.mockRestore() }
  })
})
