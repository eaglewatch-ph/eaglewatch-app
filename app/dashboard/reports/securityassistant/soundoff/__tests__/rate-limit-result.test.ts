// A rate-limited SA sound-off answers with the readable message AND retryAfter. The offline replay handler keeps a queued
// item for retry only on a result that carries retryAfter (lib/offline/handlers/soundoff.ts), so a reconnect burst that hits
// the cap is retried instead of failing for good (#2096); the online form only ever shows `error`.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fakeSupabase } from '@/lib/soundoff/__tests__/fake-supabase'

let fake = fakeSupabase({ tables: {} })

vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;${url}` }) },
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fake.client }))
vi.mock('@/lib/auth', () => ({
  requireUser: async () => ({ id: 'u1' }),
  findEmployeeIdForUserRead: async () => ({ employeeId: 'sa1', readFailed: false }),
}))
vi.mock('@/lib/rate-limit/wrap', async (orig) => ({
  ...(await orig<typeof import('@/lib/rate-limit/wrap')>()),
  gate: async () => ({ allowed: false, retryAfter: 1800 }),
}))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(), AUDIT_ACTIONS: { soundoff: {}, sa_soundoff: {} } }))

import { submitSASoundoff } from '../actions'

describe('submitSASoundoff — rate limit', () => {
  it('carries the readable message and retryAfter, with no insert', async () => {
    const fd = new FormData()
    fd.set('entry_type', 'start')
    fd.set('shift', 'DS')
    const res = await submitSASoundoff({}, fd)
    expect(res.retryAfter).toBe(1800)
    expect(res.code).toBe('rate_limit_exceeded') // the offline replay handler reads the code to hold the rest of the backlog (#304)
    expect(res.error).toBeTruthy()
    expect(res.error).not.toBe('rate_limit_exceeded')
    expect(fake.calls.some((c) => c.op === 'insert')).toBe(false)
  })
})

// #761: an SA's own queued Start / Day-Off that arrives on a later Manila day is stopped with "tell head office" (nobody else files it for an SA).
// The cap above refuses everything here, so a rate-limit answer means "not stopped for its day".
describe('submitSASoundoff — sent on a later day than it was saved', () => {
  const late = (entryType: string, hoursAgo: number) => {
    const fd = new FormData()
    fd.set('entry_type', entryType)
    fd.set('client_submission_id', 'cs-1')
    fd.set('saved_ms_ago', String(hoursAgo * 3_600_000))
    return fd
  }
  beforeEach(() => { fake = fakeSupabase({ tables: {} }); vi.useFakeTimers({ now: Date.parse('2026-10-01T09:00:00+08:00'), toFake: ['Date'] }) })
  afterEach(() => { vi.useRealTimers() })

  it.each(['start', 'day_off'])('refuses a %s saved the evening before', async (entryType) => {
    const res = await submitSASoundoff({}, late(entryType, 12))
    expect(res.error).toMatch(/Sep 30, 2026.*9:00\s?PM/)
    expect(res.error).toMatch(/tell head office/i)
    expect(res.retryAfter).toBeUndefined()
  })

  it('does not stop an End, or a Start saved the same day', async () => {
    expect((await submitSASoundoff({}, late('end', 12))).code).toBe('rate_limit_exceeded')
    expect((await submitSASoundoff({}, late('start', 8))).code).toBe('rate_limit_exceeded')
  })

  it('stays a success when the late submission had already landed, and queued when that cannot be read', async () => {
    fake = fakeSupabase({ tables: { sa_soundoffs: { select: { data: { id: 'landed' } } } } })
    await expect(submitSASoundoff({}, late('start', 12))).rejects.toMatchObject({ digest: expect.stringContaining('sa_soundoff_submitted') })
    fake = fakeSupabase({ tables: { sa_soundoffs: { select: { data: null, error: { message: 'timeout', code: '57014' } } } } })
    expect((await submitSASoundoff({}, late('start', 12))).retryAfter).toBeGreaterThan(0)
  })
})
