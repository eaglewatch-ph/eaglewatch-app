import { describe, expect, it, vi, beforeEach } from 'vitest'

// A withdrawn submission's scan is NOT deleted at once — performRenewalWithdraw keeps it for the 48h sweeper —
// so the copy must not say it is "no longer stored" (it is, for 48-72h). It is no longer AVAILABLE to the guard.
vi.mock('server-only', () => ({}))
const h = vi.hoisted(() => ({
  sub: null as { employee_id: string; file_path: string; status: string } | null,
  signed: vi.fn(),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) } }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: h.sub }) }) }) }),
    storage: { from: () => ({ createSignedUrl: h.signed }) },
  }),
}))
let employeeLink: 'ok' | 'failed' | 'none' = 'ok'
vi.mock('@/lib/auth', () => ({ findEmployeeIdForUserRead: async (supabase: unknown, userId: string) => (employeeLink === 'ok' ? { employeeId: await (await import('@/lib/auth')).findEmployeeIdForUser(supabase, userId), readFailed: false } : { employeeId: null, readFailed: employeeLink === 'failed' }), findEmployeeIdForUser: async () => 'emp-1' }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => new Error('limited') }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn() }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: vi.fn() }))
vi.mock('@/lib/doc201/renewal-submit', () => ({ performRenewalSubmit: vi.fn(), performRenewalWithdraw: vi.fn() }))

import { getMySubmissionScanUrl } from '../actions'

beforeEach(() => { h.signed.mockReset(); h.sub = null })

describe('getMySubmissionScanUrl', () => {
  it('a withdrawn submission → "no longer available" (never "no longer stored"), no signed URL minted', async () => {
    h.sub = { employee_id: 'emp-1', file_path: 'renewals/emp-1/x.pdf', status: 'withdrawn' }
    expect(await getMySubmissionScanUrl('sub-1')).toEqual({ error: 'This submission was withdrawn — its scan is no longer available.' })
    expect(h.signed).not.toHaveBeenCalled()
  })

  it('a pending submission of mine still gets its URL (control)', async () => {
    h.sub = { employee_id: 'emp-1', file_path: 'renewals/emp-1/x.pdf', status: 'pending' }
    h.signed.mockResolvedValue({ data: { signedUrl: 'https://signed/x' }, error: null })
    expect(await getMySubmissionScanUrl('sub-1')).toEqual({ ok: true, url: 'https://signed/x' })
  })

  it('someone else\'s submission → not found, no URL', async () => {
    h.sub = { employee_id: 'emp-2', file_path: 'renewals/emp-2/x.pdf', status: 'pending' }
    expect(await getMySubmissionScanUrl('sub-1')).toEqual({ error: 'Submission not found.' })
    expect(h.signed).not.toHaveBeenCalled()
  })
})

// #2096: requireOwnEmployee — a failed employees read is "could not verify", not "not linked to an employee record".
describe('requireOwnEmployee (via getMySubmissionScanUrl): employee-link read failure', () => {
  it('a failed read is the retryable message and mints no URL', async () => {
    employeeLink = 'failed'
    try {
      expect(await getMySubmissionScanUrl('sub-1')).toEqual({ error: 'Could not verify your account right now. Please try again.' })
      expect(h.signed).not.toHaveBeenCalled()
    } finally { employeeLink = 'ok' }
  })
  it('a genuine no-link keeps its message', async () => {
    employeeLink = 'none'
    try { expect(await getMySubmissionScanUrl('sub-1')).toEqual({ error: 'Your account is not linked to an employee record.' }) } finally { employeeLink = 'ok' }
  })
})
