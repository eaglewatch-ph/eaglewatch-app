import { describe, expect, it, vi, beforeEach } from 'vitest'

// Who promises is decided by the wrapper from the SESSION, never by the client: the supervisor action maps "guard will pass" to the
// guard and "original collected" to the signed-in supervisor; the guard self-service action only ever promises as the caller's own
// (alias-aware) employee row, and a guard cannot record a collected mark. The core is mocked: this is the seam.
vi.mock('server-only', () => ({}))
const { core } = vi.hoisted(() => ({ core: vi.fn() }))
vi.mock('@/lib/doc201/renewal-submit', () => ({ performRenewalSubmit: core, performRenewalWithdraw: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) },
    from: () => ({ select: () => ({ eq: () => ({ single: async () => ({ data: { status: 'active', roles: ['supervisor'] } }) }) }) }),
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('@/lib/dtr-scope', () => ({ getAccessibleDetachmentScope: async () => ({ ids: ['det-1'], readFailed: false }) }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => new Error('limited') }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true }), requireAdminSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/auth', () => ({ findEmployeeIdForUser: async () => 'emp-self', findEmployeeIdForUserRead: async () => ({ employeeId: 'emp-self', readFailed: false }) }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn() }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: vi.fn() }))
vi.mock('@/lib/doc201/renewal-notify', () => ({ notifyGuardRenewalDecided: vi.fn() }))

import { submitDoc201Renewal } from '@/app/dashboard/supervisors-portal/expiring-files/actions'
import { submitMyDoc201Renewal } from '@/app/dashboard/documents/actions'
import { submitProfileDoc201Renewal } from '@/app/dashboard/admin/human-resources/employees/[id]/doc201-renewal-actions'
import type { RenewalSubmitInput } from '../renewal-submit'

const INPUT = (employeeId: string): RenewalSubmitInput => ({
  employeeId, docKey: 'neuro_psych', proposedExpiry: '2030-01-01', issueDate: null, documentNumber: null,
  filePath: `renewals/${employeeId}/neuro_psych/abc-scan.pdf`, fileName: 'scan.pdf', fileSize: 1000, mimeType: 'application/pdf',
  hardCopy: { kind: 'guard_will_pass', promisedBy: '2026-11-16' },
})
const EMP = { id: 'emp-guard', full_name: 'Juan', detachment_id: 'det-1', status: 'active' }

beforeEach(() => { vi.resetAllMocks(); core.mockResolvedValue({ error: 'stop' }) })

describe('supervisor submit: promiserFor', () => {
  it('guard will pass -> the guard promises; collected -> the signed-in supervisor', async () => {
    await submitDoc201Renewal(INPUT('emp-guard'))
    const opts = core.mock.calls[0][2]
    expect(opts.promiserFor('guard_will_pass', EMP)).toEqual({ role: 'guard', employeeId: 'emp-guard' })
    expect(opts.promiserFor('collected', EMP)).toEqual({ role: 'supervisor', userId: 'user-1' })
    // the input (with the client's choice) goes to the core untouched; the submit gate is still the detachment scope
    expect(core.mock.calls[0][1].hardCopy).toEqual({ kind: 'guard_will_pass', promisedBy: '2026-11-16' })
    expect(opts.supervisorUserId).toBe('user-1') // the detachment scope is judged by the core, in the statement that reads the guard
  })
})

describe('guard self-upload: promiserFor', () => {
  it("I'll bring the original -> the caller's own employee row (alias-aware)", async () => {
    await submitMyDoc201Renewal(INPUT('emp-self'))
    const opts = core.mock.calls[0][2]
    expect(opts.promiserFor('guard_will_pass', EMP)).toEqual({ role: 'guard', employeeId: 'emp-self' })
  })

  it('a guard cannot record an original-collected mark', async () => {
    await submitMyDoc201Renewal(INPUT('emp-self'))
    expect(core.mock.calls[0][2].promiserFor('collected', EMP)).toEqual({ error: 'Only a supervisor can mark an original as collected.' })
  })

  it("a guard cannot promise for another guard's document: refused before the core runs", async () => {
    const res = await submitMyDoc201Renewal(INPUT('emp-someone-else'))
    expect(res).toEqual({ error: 'You can only submit renewals for your own documents.' })
    expect(core).not.toHaveBeenCalled()
  })
})

describe('HR profile submit: promiserFor', () => {
  const SUP = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  it('guard will pass -> the guard promises (HR is only recorded_by)', async () => {
    await submitProfileDoc201Renewal(INPUT('emp-guard'))
    expect(core.mock.calls[0][2].promiserFor('guard_will_pass', EMP)).toEqual({ role: 'guard', employeeId: 'emp-guard' })
  })
  it('original collected -> the supervisor HR picked, never the signed-in HR user', async () => {
    await submitProfileDoc201Renewal({ ...INPUT('emp-guard'), hardCopy: { kind: 'collected', promisedBy: '2026-11-16', supervisorUserId: SUP } })
    expect(core.mock.calls[0][2].promiserFor('collected', EMP)).toEqual({ role: 'supervisor', userId: SUP })
  })
  it('original collected without a (valid) supervisor is refused with a sentence', async () => {
    await submitProfileDoc201Renewal({ ...INPUT('emp-guard'), hardCopy: { kind: 'collected', promisedBy: '2026-11-16' } })
    expect(core.mock.calls[0][2].promiserFor('collected', EMP)).toEqual({ error: 'Pick the supervisor who collected the original.' })
    await submitProfileDoc201Renewal({ ...INPUT('emp-guard'), hardCopy: { kind: 'collected', promisedBy: '2026-11-16', supervisorUserId: 'not-a-uuid' } })
    expect(core.mock.calls[1][2].promiserFor('collected', EMP)).toEqual({ error: 'Pick the supervisor who collected the original.' })
  })
  it('the supervisor and guard wrappers ignore a supervisorUserId smuggled into the choice', async () => {
    await submitDoc201Renewal({ ...INPUT('emp-guard'), hardCopy: { kind: 'collected', promisedBy: '2026-11-16', supervisorUserId: SUP } })
    expect(core.mock.calls[0][2].promiserFor('collected', EMP)).toEqual({ role: 'supervisor', userId: 'user-1' })
  })
})
