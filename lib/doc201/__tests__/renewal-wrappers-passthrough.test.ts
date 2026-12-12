import { describe, expect, it, vi, beforeEach } from 'vitest'

// The three renewal submit wrappers and the two withdraw wrappers hand the shared core's result back
// with `if ('error' in res) return res`. `submissionMayExist` and `stale` are optional in every return
// type, so a "harmless" refactor to `return { error: res.error }` still type-checks and silently turns
// scan safety (the dialog keeps the scan) or the stale repaint off. The dialog tests mock the wrappers
// and the core test mocks below them, so this file is the only cover of the seam.
vi.mock('server-only', () => ({}))

const { core, withdrawCore } = vi.hoisted(() => ({ core: vi.fn(), withdrawCore: vi.fn() }))
vi.mock('@/lib/doc201/renewal-submit', () => ({ performRenewalSubmit: core, performRenewalWithdraw: withdrawCore }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) },
    from: () => ({
      select: () => ({ eq: () => ({ single: async () => ({ data: { status: 'active', roles: ['admin'] } }) }) }),
    }),
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('@/lib/dtr-scope', () => ({ getAccessibleDetachmentScope: async () => ({ ids: null, readFailed: false }) }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => new Error('limited'),
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: async () => ({ ok: true }),
  requireAdminSectionEdit: async () => ({ ok: true }),
}))
vi.mock('@/lib/auth', () => ({ findEmployeeIdForUser: async () => 'emp-1', findEmployeeIdForUserRead: async () => ({ employeeId: 'emp-1', readFailed: false }) }))
const notifyAdmins = vi.hoisted(() => vi.fn())
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: vi.fn() }))
vi.mock('@/lib/doc201/renewal-notify', () => ({ notifyGuardRenewalDecided: vi.fn() }))

import { submitDoc201Renewal, withdrawDoc201Renewal } from '@/app/dashboard/supervisors-portal/expiring-files/actions'
import { submitMyDoc201Renewal, withdrawMyDoc201Renewal } from '@/app/dashboard/documents/actions'
import { submitProfileDoc201Renewal } from '@/app/dashboard/admin/human-resources/employees/[id]/doc201-renewal-actions'
import type { RenewalSubmitInput } from '../renewal-submit'

const INPUT: RenewalSubmitInput = {
  employeeId: 'emp-1', docKey: 'neuro_psych', proposedExpiry: '2030-01-01', issueDate: null,
  documentNumber: null, filePath: 'renewals/emp-1/neuro_psych/abc-scan.pdf', fileName: 'scan.pdf', fileSize: 1000, mimeType: 'application/pdf',
}

beforeEach(() => {
  vi.resetAllMocks()
})

describe('renewal submit wrappers pass the flag through', () => {
  const FLAGGED = { error: 'Could not save the submission. Please try again.', submissionMayExist: true as const }

  it('submitDoc201Renewal (supervisor portal)', async () => {
    core.mockResolvedValue(FLAGGED)
    expect(await submitDoc201Renewal(INPUT)).toEqual(FLAGGED)
    expect(notifyAdmins).not.toHaveBeenCalled()
  })

  it('submitMyDoc201Renewal (guard self-service)', async () => {
    core.mockResolvedValue(FLAGGED)
    expect(await submitMyDoc201Renewal(INPUT)).toEqual(FLAGGED)
    expect(notifyAdmins).not.toHaveBeenCalled()
  })

  it('submitProfileDoc201Renewal (employee profile)', async () => {
    core.mockResolvedValue(FLAGGED)
    expect(await submitProfileDoc201Renewal(INPUT)).toEqual(FLAGGED)
    expect(notifyAdmins).not.toHaveBeenCalled()
  })
})

describe('renewal submit wrappers pass scanInUse through', () => {
  const IN_USE = { error: 'That file is already attached to another submission — choose the file again.', submissionMayExist: true as const, scanInUse: true as const }
  it.each([
    ['submitDoc201Renewal', submitDoc201Renewal],
    ['submitMyDoc201Renewal', submitMyDoc201Renewal],
    ['submitProfileDoc201Renewal', submitProfileDoc201Renewal],
  ])('%s', async (_n, fn) => {
    core.mockResolvedValue(IN_USE)
    expect(await fn(INPUT)).toEqual(IN_USE)
    expect(notifyAdmins).not.toHaveBeenCalled()
  })
})

describe('renewal withdraw wrappers pass the stale flag through', () => {
  const STALE = { error: 'This submission was already decided.', stale: true as const }

  it('withdrawDoc201Renewal (supervisor portal)', async () => {
    withdrawCore.mockResolvedValue(STALE)
    expect(await withdrawDoc201Renewal('sub-1')).toEqual(STALE)
  })

  it('withdrawMyDoc201Renewal (guard self-service)', async () => {
    withdrawCore.mockResolvedValue(STALE)
    expect(await withdrawMyDoc201Renewal('sub-1')).toEqual(STALE)
  })
})
