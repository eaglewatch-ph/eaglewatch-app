import { describe, it, expect } from 'vitest'
import { fakeSupabase } from '@/lib/soundoff/__tests__/fake-supabase'
import { listMyDayReviewDates, loadDayReviewSnapshot, loadDayReviewsForDmc } from '@/lib/sa-payroll/day-reviews-read'

const row = (over: Record<string, unknown> = {}) => ({
  dmc_id: 'd1', work_date: '2026-05-04', reviewed_by: 'u1', reviewed_at: '2026-05-04T05:00:00+00:00',
  day_fingerprint: 'a'.repeat(64), day_fingerprint_version: 1, ...over,
})

describe('loadDayReviewsForDmc', () => {
  it('maps rows to camelCase and filters on the DMC', async () => {
    const { client, calls } = fakeSupabase({ tables: { sa_payroll_day_reviews: { select: { data: [row()], error: null } } } })
    expect(await loadDayReviewsForDmc(client as never, 'd1')).toEqual([{
      dmcId: 'd1', workDate: '2026-05-04', reviewedBy: 'u1', reviewedAt: '2026-05-04T05:00:00+00:00', dayFingerprint: 'a'.repeat(64), dayFingerprintVersion: 1,
    }])
    expect(calls[0].filters).toContainEqual(['eq', 'dmc_id', 'd1'])
  })
  it('THROWS on a read error (the approve gate must treat that as unavailable, not as "no ticks")', async () => {
    const { client } = fakeSupabase({ tables: { sa_payroll_day_reviews: { select: { data: null, error: { message: 'boom' } } } } })
    await expect(loadDayReviewsForDmc(client as never, 'd1')).rejects.toBeDefined()
  })
})

describe('loadDayReviewSnapshot (approve-time read: rev FIRST, then the reviews)', () => {
  it('reads the DMC rev before the reviews and returns both', async () => {
    const { client, calls } = fakeSupabase({ tables: {
      sa_payroll_dmcs: { select: { data: { day_review_rev: 7 }, error: null } },
      sa_payroll_day_reviews: { select: { data: [row()], error: null } },
    } })
    const snap = await loadDayReviewSnapshot(client as never, 'd1')
    expect(snap.rev).toBe(7)
    expect(snap.reviews).toHaveLength(1)
    expect(calls.map((c) => c.table)).toEqual(['sa_payroll_dmcs', 'sa_payroll_day_reviews'])   // the order is the safety property
    expect(calls[0].filters).toContainEqual(['eq', 'id', 'd1'])
  })
  it('THROWS when the rev cannot be read (error, or no such DMC) - never a default of 0', async () => {
    for (const select of [{ data: null, error: { message: 'boom' } }, { data: null, error: null }, { data: { day_review_rev: 'x' }, error: null }]) {
      const { client } = fakeSupabase({ tables: { sa_payroll_dmcs: { select }, sa_payroll_day_reviews: { select: { data: [], error: null } } } })
      await expect(loadDayReviewSnapshot(client as never, 'd1')).rejects.toBeDefined()
    }
  })
  it('THROWS when the reviews cannot be read', async () => {
    const { client } = fakeSupabase({ tables: { sa_payroll_dmcs: { select: { data: { day_review_rev: 0 }, error: null } }, sa_payroll_day_reviews: { select: { data: null, error: { message: 'boom' } } } } })
    await expect(loadDayReviewSnapshot(client as never, 'd1')).rejects.toBeDefined()
  })
})

describe('listMyDayReviewDates', () => {
  it('returns the caller\'s tick dates per DMC (every requested id present), filtered by reviewer', async () => {
    const { client, calls } = fakeSupabase({ tables: { sa_payroll_day_reviews: { select: { data: [row(), row({ work_date: '2026-05-05' }), row({ dmc_id: 'd2' })], error: null } } } })
    const m = await listMyDayReviewDates(client as never, ['d1', 'd2', 'd3'], 'u1')
    expect([...m.entries()]).toEqual([['d1', ['2026-05-04', '2026-05-05']], ['d2', ['2026-05-04']], ['d3', []]])
    expect(calls[0].filters).toContainEqual(['eq', 'reviewed_by', 'u1'])
  })
  it('chunks > 50 ids; no ids -> no query; read error throws', async () => {
    const ids = Array.from({ length: 120 }, (_, i) => `d${i}`)
    const { client, calls } = fakeSupabase({ tables: { sa_payroll_day_reviews: { select: [{ data: [], error: null }, { data: [], error: null }, { data: [], error: null }] } } })
    await listMyDayReviewDates(client as never, ids, 'u1')
    const inLists = calls.flatMap((c) => c.filters.filter((f) => f[0] === 'in' && f[1] === 'dmc_id').map((f) => f[2] as string[]))
    expect(inLists).toHaveLength(3)
    expect(inLists.every((l) => l.length <= 50)).toBe(true)
    expect(inLists.flat().sort()).toEqual([...ids].sort())
    expect(calls.every((c) => c.filters.some((f) => f[0] === 'eq' && f[1] === 'reviewed_by' && f[2] === 'u1'))).toBe(true)
    const none = fakeSupabase({ tables: {} })
    expect((await listMyDayReviewDates(none.client as never, [], 'u1')).size).toBe(0)
    expect(none.calls).toHaveLength(0)
    const bad = fakeSupabase({ tables: { sa_payroll_day_reviews: { select: { data: null, error: { message: 'boom' } } } } })
    await expect(listMyDayReviewDates(bad.client as never, ['d1'], 'u1')).rejects.toBeDefined()
  })
})
