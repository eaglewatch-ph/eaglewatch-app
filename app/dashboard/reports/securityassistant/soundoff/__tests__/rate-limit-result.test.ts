// A rate-limited SA sound-off answers with the readable message AND retryAfter. The offline replay handler keeps a queued
// item for retry only on a result that carries retryAfter (lib/offline/handlers/soundoff.ts), so a reconnect burst that hits
// the cap is retried instead of failing for good (#2096); the online form only ever shows `error`.
import { describe, it, expect, vi } from 'vitest'
import { fakeSupabase } from '@/lib/soundoff/__tests__/fake-supabase'

const fake = fakeSupabase({ tables: {} })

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
