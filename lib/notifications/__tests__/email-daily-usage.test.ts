import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }))

// Fake email_send_log: head count query vs the cc/bcc row query.
let headResult: { count: number | null; error: unknown } = { count: 0, error: null }
let copyRows: { cc_count: number; bcc_count: number; source?: string; to_email?: string }[] = []
const reads = vi.fn()
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => ({
      select: (_cols: string, opts?: { head?: boolean }) => {
        reads()
        const chain: Record<string, unknown> = {}
        const self = () => chain
        chain.eq = self; chain.gte = self; chain.or = self; chain.order = self
        if (opts?.head) chain.then = (res: (v: unknown) => unknown) => res(headResult)
        else chain.range = async () => ({ data: copyRows, error: null, status: 200 })
        return chain
      },
    }),
  }),
}))

import {
  getEmailsSentToday, holdPoints, holdTierFor, noteEmailsAccepted, parseEmailDailyLimit, providerDayStartUtc, resetEmailDailyUsageCache,
} from '../email-daily-usage'

describe('holdTierFor', () => {
  it('holds nothing under half, low from half, low and medium from three quarters', () => {
    expect(holdTierFor(99, 200)).toEqual([])
    expect(holdTierFor(100, 200)).toEqual(['low'])
    expect(holdTierFor(149, 200)).toEqual(['low'])
    expect(holdTierFor(150, 200)).toEqual(['low', 'medium'])
    expect(holdTierFor(500, 200)).toEqual(['low', 'medium'])
  })
  it('never lists high or critical', () => {
    expect(holdTierFor(10_000, 200)).not.toContain('high')
    expect(holdTierFor(10_000, 200)).not.toContain('critical')
  })
  it('holdPoints matches the tiers at the default limit', () => {
    expect(holdPoints(200)).toEqual({ low: 100, medium: 150 })
  })
})

describe('parseEmailDailyLimit', () => {
  it('uses a positive integer and falls back to 200 for anything else', () => {
    expect(parseEmailDailyLimit('50')).toBe(50)
    expect(parseEmailDailyLimit(' 80 ')).toBe(80)
    for (const bad of [undefined, '', '0', '-5', '12.5', 'abc', '1e3']) expect(parseEmailDailyLimit(bad)).toBe(200)
  })
})

describe('providerDayStartUtc', () => {
  it('is UTC midnight, not PHT midnight (Resend resets at 8:00 AM PHT)', () => {
    // 07:30 PHT on 6 Dec is still the 5 Dec quota day (23:30 UTC).
    expect(providerDayStartUtc(new Date('2026-12-05T23:30:00Z')).toISOString()).toBe('2026-12-05T00:00:00.000Z')
    expect(providerDayStartUtc(new Date('2026-12-06T00:00:00Z')).toISOString()).toBe('2026-12-06T00:00:00.000Z')
  })
})

describe('getEmailsSentToday', () => {
  beforeEach(() => { resetEmailDailyUsageCache(); reads.mockClear(); headResult = { count: 0, error: null }; copyRows = [] })
  const T0 = new Date('2026-12-05T10:00:00Z')

  it('counts sent rows plus the cc/bcc of rows that carry any', async () => {
    headResult = { count: 90, error: null }; copyRows = [{ cc_count: 3, bcc_count: 2 }, { cc_count: 0, bcc_count: 5 }]
    expect(await getEmailsSentToday(T0)).toBe(100)
  })
  it('a failed read returns null (callers fail open) instead of 0', async () => {
    headResult = { count: null, error: { message: 'boom' } }
    expect(await getEmailsSentToday(T0)).toBeNull()
  })
  it('serves the cache inside the TTL, adds own accepted sends, refreshes after it and on a new UTC day', async () => {
    headResult = { count: 10, error: null }
    expect(await getEmailsSentToday(T0)).toBe(10)
    const readsAfterFirst = reads.mock.calls.length
    noteEmailsAccepted(3, T0)
    expect(await getEmailsSentToday(new Date(T0.getTime() + 30_000))).toBe(13)
    expect(reads.mock.calls.length).toBe(readsAfterFirst)
    headResult = { count: 40, error: null }
    expect(await getEmailsSentToday(new Date(T0.getTime() + 61_000))).toBe(40)
    headResult = { count: 1, error: null }
    expect(await getEmailsSentToday(new Date('2026-12-06T00:00:05Z'))).toBe(1)
  })
})

describe('getEmailsSentToday under a burst and a bad read', () => {
  beforeEach(() => { resetEmailDailyUsageCache(); reads.mockClear(); headResult = { count: 0, error: null }; copyRows = [] })
  const T0 = new Date('2026-12-05T10:00:00Z')

  it('counts every To address of an incident row, not one (the provider charged all of them)', async () => {
    headResult = { count: 10, error: null }
    copyRows = [{ source: 'incident', to_email: 'a@x.test, b@x.test, c@x.test', cc_count: 2, bcc_count: 0 }, { source: 'incident', to_email: 'a@x.test', cc_count: 0, bcc_count: 0 }]
    expect(await getEmailsSentToday(T0)).toBe(10 + 2 + 2)
  })
  it('callers on an expired cache share ONE read instead of each querying the table', async () => {
    headResult = { count: 5, error: null }
    const all = await Promise.all(Array.from({ length: 8 }, () => getEmailsSentToday(T0)))
    expect(all).toEqual(Array(8).fill(5))
    expect(reads).toHaveBeenCalledTimes(2) // one head count + one copies page, not 16
  })
  it('a failed refresh keeps the still-valid count (retried after 15 s) instead of failing the whole instance open', async () => {
    headResult = { count: 120, error: null }
    expect(await getEmailsSentToday(T0)).toBe(120)
    headResult = { count: null, error: { message: 'boom' } }
    expect(await getEmailsSentToday(new Date(T0.getTime() + 61_000))).toBe(120)
    headResult = { count: 130, error: null }
    expect(await getEmailsSentToday(new Date(T0.getTime() + 70_000))).toBe(120) // still inside the 15 s retry wait
    expect(await getEmailsSentToday(new Date(T0.getTime() + 77_000))).toBe(130)
  })
})
