// app/dashboard/reports/securityassistant/inspection/other/__tests__/submit-role-order.test.ts
// submitSAOtherActivity (sa_other_activities): owner decision 2026-10-07 — filing is for
// SAs and the admin tier. The role refusal must win over the replay short-circuit and
// come before the rate limit, so a supervisor who is not also an SA never gets a success
// redirect for a matching client_submission_id and never burns quota. A failed profile
// read is retryable (the offline 'sa-other-activity' handler keeps the queued item).
import { describe, it, expect, vi, beforeEach } from 'vitest'

const s: Record<string, unknown> = {}
const calls: string[] = []
const revalidated: string[] = []

vi.mock('next/cache', () => ({ revalidatePath: vi.fn((p: string) => { revalidated.push(p) }) }))
vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => { throw { digest: `NEXT_REDIRECT;replace;${url};307;` } }),
}))
vi.mock('@/lib/auth', () => ({
  requireUser: vi.fn(async () => ({ id: 'u1' })),
  findEmployeeIdForUserRead: async (supabase: unknown, userId: string) => ({ employeeId: s.employeeReadFailed === true ? null : await (await import('@/lib/auth')).findEmployeeIdForUser(supabase, userId), readFailed: s.employeeReadFailed === true }), findEmployeeIdForUser: vi.fn(async () => (s.employeeId === undefined ? 'sa1' : s.employeeId)),
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: vi.fn(async () => ({ ok: true, access: {} })),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async () => { calls.push('rate'); return s.gateRefusal ?? { allowed: true } }),
  rateLimitError: vi.fn((r: { retryAfter: number }) => ({ error: 'rate_limit_exceeded', message: 'slow down', retryAfter: r.retryAfter })),
}))
vi.mock('@/lib/supabase/idempotency', () => ({ isDuplicateClientSubmission: vi.fn(() => false) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (tbl: string) => {
      if (tbl === 'profiles') {
        const result = { data: s.profile === undefined ? { roles: ['sa'], status: 'active' } : s.profile, error: s.profileError ?? null }
        return { select: () => ({ eq: () => ({ maybeSingle: async () => result }) }) }
      }
      return {
        select: () => ({ eq: () => ({ maybeSingle: async () => { calls.push('probe'); return { data: s.existingRow ?? null } } }) }),
        insert: () => { calls.push('insert'); return Promise.resolve({ error: null }) },
      }
    },
  }),
}))

import { submitSAOtherActivity } from '../actions'

const SUCCESS = { digest: expect.stringContaining('?flash=sa_other_activity_submitted') }
function fd() {
  const f = new FormData()
  f.set('client_submission_id', 'c1')
  f.set('category', 'cctv_review')
  f.set('activity_date', '2026-10-06')
  f.set('time_in', '08:00')
  f.set('time_out', '09:00')
  return f
}
beforeEach(() => {
  for (const key of Object.keys(s)) delete s[key]
  calls.length = 0; revalidated.length = 0
})

describe('submitSAOtherActivity — role refusal ordering', () => {
  it.each([[['supervisor']], [['guard', 'supervisor']], [['guard']]])('%j + a matching replay: refused, NOT a success redirect', async (roles) => {
    s.profile = { roles, status: 'active' }; s.existingRow = { id: 'act-1' }
    expect(await submitSAOtherActivity({}, fd())).toEqual({ error: 'Not allowed.' })
    expect(revalidated).toEqual([])
    expect(calls).not.toContain('rate')
    expect(calls).not.toContain('insert')
  })

  it.each([[['supervisor']], [['guard']]])('%j with a fresh submission: refused, rate limit NOT spent, nothing inserted', async (roles) => {
    s.profile = { roles, status: 'active' }
    expect(await submitSAOtherActivity({}, fd())).toEqual({ error: 'Not allowed.' })
    expect(calls).not.toContain('rate')
    expect(calls).not.toContain('insert')
  })

  it('a missing profile row (no error) is refused the same way', async () => {
    s.profile = null
    expect(await submitSAOtherActivity({}, fd())).toEqual({ error: 'Not allowed.' })
    expect(calls).not.toContain('rate')
    expect(calls).not.toContain('insert')
  })

  it('a profile read ERROR is retryable (retryAfter), not a refusal — even with a replay on file; nothing spent or written', async () => {
    s.profileError = { message: 'db down' }; s.existingRow = { id: 'act-1' }
    expect(await submitSAOtherActivity({}, fd())).toEqual({ error: 'Could not verify your access right now. Please try again.', retryAfter: 30 })
    expect(revalidated).toEqual([])
    expect(calls).not.toContain('rate')
    expect(calls).not.toContain('insert')
  })

  it.each([
    [['sa']], [['guard', 'supervisor', 'sa']], [['admin']], [['super_admin']], [['department_manager']],
  ])('%j + a matching replay: still the success redirect, no rate-limit spend', async (roles) => {
    s.profile = { roles, status: 'active' }; s.existingRow = { id: 'act-1' }
    await expect(submitSAOtherActivity({}, fd())).rejects.toMatchObject(SUCCESS)
    expect(calls).not.toContain('rate')
    expect(calls).not.toContain('insert')
  })

  it.each([
    [['guard', 'supervisor', 'sa']], [['admin']], [['super_admin']], [['department_manager']],
  ])('%j with a fresh submission: rate limit, then insert, then the success redirect', async (roles) => {
    s.profile = { roles, status: 'active' }
    await expect(submitSAOtherActivity({}, fd())).rejects.toMatchObject(SUCCESS)
    expect(calls.filter((c) => c !== 'probe')).toEqual(['rate', 'insert'])
  })

  it('an SA with no employee link still gets the link error before the rate limit (unchanged)', async () => {
    s.profile = { roles: ['sa'], status: 'active' }; s.employeeId = null
    expect(await submitSAOtherActivity({}, fd())).toEqual({ error: 'No employee record linked to your account. Ask an admin to link your account.' })
    expect(calls).not.toContain('rate')
    expect(calls).not.toContain('insert')
  })
})

// #2096: a failed employees READ is "could not verify" (retryAfter, the only result the offline replay handler keeps queued),
// never "no employee linked" (a permanent failure of a queued submission); a genuine no-link keeps its message.
describe('submitSAOtherActivity: employee-link read failure', () => {
  it('a failed employee-link read is retryable, writes nothing and spends no rate limit', async () => {
    s.employeeReadFailed = true
    expect(await submitSAOtherActivity({}, fd())).toEqual({ error: 'Could not verify your access right now. Please try again.', retryAfter: 30 })
    expect(calls).not.toContain('insert')
    expect(calls).not.toContain('rate')
  })
  it('a genuine no-link (read succeeded, no employee) keeps the "no employee record" message, without retryAfter', async () => {
    s.employeeId = null
    expect(await submitSAOtherActivity({}, fd())).toEqual({ error: 'No employee record linked to your account. Ask an admin to link your account.' })
  })
})

// #2480: the offline 'sa-other-activity' handler keeps a queued item only on a result carrying retryAfter; a refusal at the hourly
// limit without it fails the queued activity for good.
describe('submitSAOtherActivity: rate-limit refusal', () => {
  it('a refused gate returns the message WITH retryAfter and inserts nothing', async () => {
    s.gateRefusal = { allowed: false, retryAfter: 1800 }
    expect(await submitSAOtherActivity({}, fd())).toEqual({ error: 'slow down', code: 'rate_limit_exceeded', retryAfter: 1800 })
    expect(calls).not.toContain('insert')
  })
})
