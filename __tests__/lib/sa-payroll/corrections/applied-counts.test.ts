import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeAdmin, uid, SA, OTHER_SA, PERIOD_1, PERIOD_2, twins, type Req } from './fake-admin'

vi.mock('server-only', () => ({}))
import { loadAppliedFixCounts, appliedFixKey } from '@/lib/sa-payroll/corrections/applied-counts'

type Row = Record<string, unknown>
// PERIOD_1 = 2026-05-01..2026-05-15 (id 'p1'), PERIOD_2 = 2026-05-16..2026-05-31 (id 'p2'); twins() adds 'p1-b1' / 'p2-b1' with the same dates
const fix = (n: number, snapAt: string, o: Row = {}): Row => ({
  id: uid(n), sa_id: SA, status: 'applied', proposed_at: null, reviewer_proposed_at: null,
  target_snapshot: { id: uid(n), submitted_at: snapAt }, ...o,
})
const tables = (corrections: Row[], periods: Row[] = [PERIOD_1, PERIOD_2]) => ({ sa_soundoff_corrections: corrections, payroll_periods: periods })
const onCorr = (q: Req) => q.table === 'sa_soundoff_corrections'
const pairs = (saId = SA) => [{ saId, periodId: 'p1' }, { saId, periodId: 'p2' }]
const counts = async (corrections: Row[]) => {
  const m = await loadAppliedFixCounts(fakeAdmin({ tables: tables(corrections) }).client, pairs())
  return [m.get(appliedFixKey(SA, 'p1')), m.get(appliedFixKey(SA, 'p2'))]
}
beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}) })

describe('loadAppliedFixCounts', () => {
  it('counts applied fixes per (SA, period) with an entry for every pair (0 when none), and reads the committed-time columns only', async () => {
    const fake = fakeAdmin({ tables: tables([
      fix(1, '2026-05-02T01:00:00.000Z'), fix(2, '2026-05-03T01:00:00.000Z', { proposed_at: '2026-05-03T02:00:00.000Z' }),
      fix(3, '2026-05-20T01:00:00.000Z'), fix(4, '2026-05-02T01:00:00.000Z', { sa_id: OTHER_SA }),
    ]) })
    const m = await loadAppliedFixCounts(fake.client, [{ saId: SA, periodId: 'p1' }, { saId: SA, periodId: 'p2' }, { saId: OTHER_SA, periodId: 'p2' }])
    expect(m.get(appliedFixKey(SA, 'p1'))).toBe(2)
    expect(m.get(appliedFixKey(SA, 'p2'))).toBe(1)
    expect(m.get(appliedFixKey(OTHER_SA, 'p2'))).toBe(0)
    expect(m.size).toBe(3)
    const cols = fake.requests.find(onCorr)!.cols ?? ''
    expect(cols).toContain('reviewer_proposed_at')
    expect(cols).toContain('target_snapshot')
    expect(cols).not.toMatch(/\b(before|after)\b/)   // the committed images are NOT the source: the stored times are
  })
  it('only status = applied counts (a reverted, rejected or waiting fix does not)', async () => {
    const fake = fakeAdmin({ tables: tables([fix(1, '2026-05-02T01:00:00.000Z', { status: 'reverted' }), fix(2, '2026-05-02T01:00:00.000Z', { status: 'requested' }), fix(3, '2026-05-02T01:00:00.000Z')]) })
    const m = await loadAppliedFixCounts(fake.client, [{ saId: SA, periodId: 'p1' }])
    expect(m.get(appliedFixKey(SA, 'p1'))).toBe(1)
    expect(fake.requests.find(onCorr)!.filters).toContainEqual(['eq', ['status', 'applied']])
  })

  // ---- the duty rule, explicit counts (derived by hand from PHT dates, PHT = UTC+8; every add_* row is a VALID correction: add_end S < T <= S + 24h, add_start E - 24h <= T < E) ----
  it('a SAME-DAY May 16 duty (add_end 09:00 -> 17:00 PHT) counts on 16-31 ONLY, not on 1-15', async () => {
    expect(await counts([fix(1, '2026-05-16T01:00:00.000Z', { kind: 'add_end', proposed_at: '2026-05-16T09:00:00.000Z' })])).toEqual([0, 1])
  })
  it('an OVERNIGHT duty (Start May 15 22:00 PHT -> End May 16 02:00 PHT, add_end) counts on BOTH', async () => {
    expect(await counts([fix(1, '2026-05-15T14:00:00.000Z', { kind: 'add_end', proposed_at: '2026-05-15T18:00:00.000Z' })])).toEqual([1, 1])
  })
  it('ADJUSTED across the boundary: the SA asked the 16th (10:00 PHT, 18h after the Start), the reviewer applied the 15th (22:00 PHT) -> 1-15 ONLY (the SA ask is not what was applied)', async () => {
    expect(await counts([fix(1, '2026-05-15T08:00:00.000Z', { kind: 'add_end', proposed_at: '2026-05-16T02:00:00.000Z', reviewer_proposed_at: '2026-05-15T14:00:00.000Z' })])).toEqual([1, 0])
  })
  it('ADJUSTED into the next day: asked May 15 22:00 PHT, applied May 16 01:00 PHT -> BOTH (the Start is still on the 15th)', async () => {
    expect(await counts([fix(1, '2026-05-15T08:00:00.000Z', { kind: 'add_end', proposed_at: '2026-05-15T14:00:00.000Z', reviewer_proposed_at: '2026-05-15T17:00:00.000Z' })])).toEqual([1, 1])
  })
  it('correct_time moving a sound-off from 10:00 PHT May 16 to 23:00 PHT May 15 counts on BOTH (it left 16-31 and joined 1-15); an untimed trash is judged by the target alone', async () => {
    expect(await counts([fix(1, '2026-05-16T02:00:00.000Z', { kind: 'correct_time', proposed_at: '2026-05-15T15:00:00.000Z' })])).toEqual([1, 1])
    expect(await counts([fix(1, '2026-05-20T01:00:00.000Z', { kind: 'trash' })])).toEqual([0, 1])
  })
  it('the day is the PHT day, not the UTC day: a trash at 05-15T16:00:00.000Z (May 16 00:00 PHT) is 16-31 only; at 05-15T15:59:59.999Z (May 15 23:59 PHT) it is 1-15 only', async () => {
    expect(await counts([fix(1, '2026-05-15T16:00:00.000Z', { kind: 'trash' })])).toEqual([0, 1])
    expect(await counts([fix(1, '2026-05-15T15:59:59.999Z', { kind: 'trash' })])).toEqual([1, 0])
  })
  it('a batch-twin period id answers exactly like the surviving one', async () => {
    const fake = fakeAdmin({ tables: tables([fix(1, '2026-05-15T08:00:00.000Z', { kind: 'add_end', proposed_at: '2026-05-16T02:00:00.000Z', reviewer_proposed_at: '2026-05-15T14:00:00.000Z' })], twins(PERIOD_1, PERIOD_2)) })
    const m = await loadAppliedFixCounts(fake.client, [{ saId: SA, periodId: 'p1-b1' }, { saId: SA, periodId: 'p2-b1' }])
    expect([m.get(appliedFixKey(SA, 'p1-b1')), m.get(appliedFixKey(SA, 'p2-b1'))]).toEqual([1, 0])
  })

  it('is batched and chunked: 120 SAs make ceil(120/50) = 3 corrections reads, never one .in() of 120 ids; every SA still answered', async () => {
    const sas = Array.from({ length: 120 }, (_, i) => uid(7000 + i))
    const fake = fakeAdmin({ tables: tables(sas.map((s, i) => fix(100 + i, '2026-05-02T01:00:00.000Z', { sa_id: s }))) })
    const m = await loadAppliedFixCounts(fake.client, sas.map((saId) => ({ saId, periodId: 'p1' })))
    expect(m.size).toBe(120)
    expect([...m.values()].every((n) => n === 1)).toBe(true)
    const reads = fake.requests.filter(onCorr)
    expect(reads).toHaveLength(3)
    expect(reads.every((q) => q.filters.every(([op, a]) => op !== 'in' || (a[1] as unknown[]).length <= 50))).toBe(true)
  })
  it('no pairs -> empty map and NO reads', async () => {
    const fake = fakeAdmin({ tables: tables([]) })
    expect((await loadAppliedFixCounts(fake.client, [])).size).toBe(0)
    expect(fake.requests).toHaveLength(0)
  })
  it('STRICT: a failed corrections read, a failed periods read, a lost request or an unknown period id REJECTS (never a 0)', async () => {
    const t = tables([fix(1, '2026-05-02T01:00:00.000Z')])
    await expect(loadAppliedFixCounts(fakeAdmin({ tables: t, failWhen: onCorr }).client, [{ saId: SA, periodId: 'p1' }])).rejects.toThrow()
    await expect(loadAppliedFixCounts(fakeAdmin({ tables: t, failWhen: (q) => q.table === 'payroll_periods' }).client, [{ saId: SA, periodId: 'p1' }])).rejects.toThrow()
    await expect(loadAppliedFixCounts(fakeAdmin({ tables: t, lostWhen: onCorr }).client, [{ saId: SA, periodId: 'p1' }])).rejects.toThrow()
    await expect(loadAppliedFixCounts(fakeAdmin({ tables: t }).client, [{ saId: SA, periodId: 'no-such-period' }])).rejects.toThrow('period not found')
  })
  it('STRICT, scoped: an unreadable stored instant gives NO entry (unknown, never a 0) for that SA only; another SA on the same call is still answered', async () => {
    const fake = fakeAdmin({ tables: tables([fix(2, 'garbage'), fix(3, '2026-05-02T01:00:00.000Z', { sa_id: OTHER_SA })]) })
    const m = await loadAppliedFixCounts(fake.client, [{ saId: SA, periodId: 'p1' }, { saId: SA, periodId: 'p2' }, { saId: OTHER_SA, periodId: 'p1' }])
    expect(m.has(appliedFixKey(SA, 'p1'))).toBe(false)
    expect(m.has(appliedFixKey(SA, 'p2'))).toBe(false)
    expect(m.get(appliedFixKey(OTHER_SA, 'p1'))).toBe(1)
  })
  it('a missing / non-ISO snapshot instant is still FETCHED by the bounded read (so it stays unknown instead of being dropped from the count)', async () => {
    for (const snap of [{ id: 'x' }, { id: 'x', submitted_at: 'garbage' }, { id: 'x', submitted_at: null }]) {
      const fake = fakeAdmin({ tables: tables([fix(1, 'ignored', { target_snapshot: snap })]) })
      const m = await loadAppliedFixCounts(fake.client, [{ saId: SA, periodId: 'p1' }])
      expect(fake.requests.find(onCorr)!.returned).toBe(1)
      expect(m.has(appliedFixKey(SA, 'p1'))).toBe(false)
    }
  })
})

// ---- the read is bounded IN THE QUERY by the periods' PHT window, widened by the correction-shape slack (48 h = CORRECT_TIME_MAX_SHIFT_MS >= the 24 h add_* gap) ----
// p1 = May 1..15 PHT -> window 2026-04-28T16:00:00.000Z (May 1 00:00 PHT - 48 h) .. 2026-05-17T15:59:59.999Z (May 15 23:59:59.999 PHT + 48 h)
describe('loadAppliedFixCounts: bounded by the period window', () => {
  const LO = '2026-04-28T16:00:00.000Z'
  const HI = '2026-05-17T15:59:59.999Z'
  const orFilter = (fake: ReturnType<typeof fakeAdmin>) => String(fake.requests.find(onCorr)!.filters.find(([op]) => op === 'or')?.[1][0])
  it('the corrections query carries the PHT window bounds (not UTC midnight) plus the slack', async () => {
    const fake = fakeAdmin({ tables: tables([]) })
    await loadAppliedFixCounts(fake.client, [{ saId: SA, periodId: 'p1' }])
    const f = orFilter(fake)
    expect(f).toContain(`and(target_snapshot->>submitted_at.gte.${LO},target_snapshot->>submitted_at.lte.${HI})`)
  })
  it('the window is the UNION of every period on the call', async () => {
    const fake = fakeAdmin({ tables: tables([]) })
    await loadAppliedFixCounts(fake.client, [{ saId: SA, periodId: 'p2' }, { saId: OTHER_SA, periodId: 'p1' }])
    expect(orFilter(fake)).toContain(`gte.${LO},target_snapshot->>submitted_at.lte.2026-06-02T15:59:59.999Z)`)
  })
  it('a row 1 ms outside the window on either side is not fetched; rows exactly on the slack edge are fetched AND counted', async () => {
    const fake = fakeAdmin({ tables: tables([
      fix(1, '2026-04-28T15:59:59.999Z', { kind: 'trash' }),                                            // 1 ms before the window
      fix(2, '2026-05-17T16:00:00.000Z', { kind: 'trash' }),                                            // 1 ms after
      fix(3, LO, { kind: 'correct_time', proposed_at: '2026-04-30T16:00:00.000Z' }),                    // moved exactly 48 h INTO May 1 00:00 PHT
      fix(4, HI, { kind: 'correct_time', proposed_at: '2026-05-15T15:59:59.999Z' }),                    // moved exactly 48 h back INTO May 15 23:59:59.999 PHT
      fix(5, '2026-05-02T01:00:00.000Z'),                                                               // plainly inside
    ]) })
    const m = await loadAppliedFixCounts(fake.client, [{ saId: SA, periodId: 'p1' }])
    expect(fake.requests.find(onCorr)!.returned).toBe(3)
    expect(m.get(appliedFixKey(SA, 'p1'))).toBe(3)
  })
  // R1-B1: a MALFORMED instant that still looks like 20…Z (month 13, hour 25) sorts outside the text window; it must still be fetched so the strict reader answers unknown
  it('a malformed instant shaped like an ISO-Z one (month 13, day 32, hour 25, minute 60) is still FETCHED although it sorts outside the text window, and the SA stays unknown', async () => {
    for (const bad of ['2026-13-01T00:00:00.000Z', '2026-05-32T00:00:00.000Z', '2026-05-01T25:00:00.000Z', '2026-05-01T00:60:00.000Z']) {
      const fake = fakeAdmin({ tables: tables([fix(1, bad, { kind: 'trash' }), fix(2, '2026-05-02T01:00:00.000Z', { sa_id: OTHER_SA })]) })
      const m = await loadAppliedFixCounts(fake.client, [{ saId: SA, periodId: 'p1' }, { saId: OTHER_SA, periodId: 'p1' }])
      expect(fake.requests.find(onCorr)!.returned).toBe(2)
      expect(m.has(appliedFixKey(SA, 'p1'))).toBe(false)
      expect(m.get(appliedFixKey(OTHER_SA, 'p1'))).toBe(1)
    }
  })
  it('a calendar-invalid day (Feb 30, Apr 31, Feb 29 in a non-leap year) is fetched too, even though it sorts outside the window; the reader sees what JS makes of it and the row is not lost', async () => {
    // JS rolls these over (Feb 30 -> Mar 2, Apr 31 -> May 1 = inside p1, Feb 29 2026 -> Mar 1); the reader answers on that instant, so what matters is the row reaches it
    for (const [odd, inP1] of [['2026-02-30T00:00:00.000Z', 0], ['2026-04-31T00:00:00.000Z', 1], ['2026-02-29T00:00:00.000Z', 0]] as const) {
      const fake = fakeAdmin({ tables: tables([fix(1, odd, { kind: 'trash' })]) })
      const m = await loadAppliedFixCounts(fake.client, [{ saId: SA, periodId: 'p1' }])
      expect(fake.requests.find(onCorr)!.returned).toBe(1)
      expect(m.get(appliedFixKey(SA, 'p1'))).toBe(inP1)
    }
  })
  it('a VALID canonical instant just outside the window (and a leap-day Feb 29) is still NOT fetched', async () => {
    const fake = fakeAdmin({ tables: tables([fix(1, '2026-04-28T15:59:59.999Z', { kind: 'trash' }), fix(2, '2028-02-29T00:00:00.000Z', { kind: 'trash' })]) })
    await loadAppliedFixCounts(fake.client, [{ saId: SA, periodId: 'p1' }])
    expect(fake.requests.find(onCorr)!.returned).toBe(0)
  })
  it('the 24 h add_* edge is inside the slack: an End added 24 h after a Start that sits before the window still counts', async () => {
    const m = await loadAppliedFixCounts(fakeAdmin({ tables: tables([
      fix(1, '2026-04-29T16:00:00.000Z', { kind: 'add_end', proposed_at: '2026-04-30T16:00:00.000Z' }),   // Start Apr 30 00:00 PHT, End May 1 00:00 PHT
    ]) }).client, [{ saId: SA, periodId: 'p1' }])
    expect(m.get(appliedFixKey(SA, 'p1'))).toBe(1)
  })
})
