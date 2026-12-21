import { describe, it, expect, vi, beforeEach } from 'vitest'

// #2053: submitAugmentationReport used to RETURN { ok:false, error:'Not authenticated' } when the live user check found
// nobody (a session revoked inside the JWT's lifetime), which the offline replay filed as a permanent failure. It now throws
// the signed-out Error like the other offline-form actions. Its role/section gates run first and are untouched.

const access = vi.hoisted(() => ({ value: { detachmentIds: ['d1'] } as { detachmentIds: string[]; readFailed?: boolean }, user: null as { id: string } | null, profileReadFailed: false, sectionThrows: false, limited: false }))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: access.user } }) } }),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => (access.limited ? { allowed: false, retryAfter: 1800 } : { allowed: true }),
  rateLimitError: (r: { retryAfter: number }) => ({ error: 'rate_limit_exceeded', message: 'limited', retryAfter: r.retryAfter }),
}))
vi.mock('@/lib/auth', () => ({
  requireSupervisorOrAdmin: async () => access.value,
  getMyProfileRead: async () => ({ profile: access.profileReadFailed || !access.user ? null : { roles: ['supervisor'], status: 'active' }, readFailed: access.profileReadFailed }),
  activeRoles: (p: { roles: string[] } | null) => p?.roles ?? [],
  assertDetachmentAccess: async (a: { detachmentIds: string[] }, id: string) => a.detachmentIds.includes(id),
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => { if (access.sectionThrows) throw new Error('Could not load admin restrictions'); return { ok: true } } }))

import { submitAugmentationReport } from '@/app/dashboard/supervisors-portal/daily-reports/actions'
import { SIGNED_OUT_DIGEST } from '@/lib/auth/signed-out'

beforeEach(() => { access.value = { detachmentIds: ['d1'] }; access.user = null; access.profileReadFailed = false; access.sectionThrows = false; access.limited = false })

describe('submitAugmentationReport — no signed-in user', () => {
  // #2196 R2-B1: with no verified user the profile read answers { profile: null, readFailed: false }; that is signed-out (retryable), not a Forbidden the replay files as permanent.
  it('throws the signed-out Error instead of returning Not authenticated', async () => {
    const fd = new FormData()
    fd.set('detachmentId', 'd1')
    const err = await submitAugmentationReport(fd).then(() => null, (e) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as { digest?: string }).digest).toBe(SIGNED_OUT_DIGEST)
  })
})

// #2196: a failed supervisor-scope read leaves detachmentIds [], which used to answer "You are not assigned to this detachment."
// and the offline replay failed the queued report for good. It now answers retryable (retryAfter), like the #2187 gates.
describe('submitAugmentationReport — supervisor scope read failed', () => {
  const fd = () => { const f = new FormData(); f.set('detachmentId', 'd1'); return f }
  it('answers retryable, not "not assigned"', async () => {
    access.user = { id: 'u1' }
    access.value = { detachmentIds: [], readFailed: true }
    expect(await submitAugmentationReport(fd())).toMatchObject({ ok: false, retryAfter: 30, error: expect.stringContaining('try again') })
  })
  it('a genuinely unassigned supervisor is still refused for good (no retryAfter)', async () => {
    access.user = { id: 'u1' }
    access.value = { detachmentIds: ['other'] }
    const res = await submitAugmentationReport(fd())
    expect(res).toEqual({ ok: false, error: 'You are not assigned to this detachment.' })
  })
})

// #2196 review round 1: the profile read (role check) and the section gate's own reads fail transiently too; either one used to
// file a queued report as permanently failed (a Forbidden throw / a plain Error / an answer without retryAfter).
describe('submitAugmentationReport — role and section gate read failures are retryable', () => {
  const fd = () => { const f = new FormData(); f.set('detachmentId', 'd1'); return f }
  it('a failed profile read answers with retryAfter', async () => {
    access.user = { id: 'u1' }; access.profileReadFailed = true
    expect(await submitAugmentationReport(fd())).toMatchObject({ ok: false, retryAfter: 30 })
  })
  it('a throw from the section gate answers with retryAfter, not a permanent Error', async () => {
    access.user = { id: 'u1' }; access.sectionThrows = true
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await submitAugmentationReport(fd())).toMatchObject({ ok: false, retryAfter: 30 })
  })
})

// Catches: a queued augmentation report failing for good at the hourly cap (the refusal carried only the text), so the rest of the backlog is not held.
describe('submitAugmentationReport — rate limit', () => {
  it('keeps the readable text in error and adds the code and deadline the offline replay reads', async () => {
    access.user = { id: 'u1' }
    access.limited = true
    const f = new FormData(); f.set('detachmentId', 'd1')
    expect(await submitAugmentationReport(f)).toEqual({ ok: false, error: 'limited', code: 'rate_limit_exceeded', retryAfter: 1800 })
  })
})
