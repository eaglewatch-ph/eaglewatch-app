import { describe, it, expect, vi, beforeEach } from 'vitest'

// #2672. Failure caught: an admin whose detachments-list read failed (detachmentIds [] only because nothing was read) was told
// "You don't have access to this detachment." (a permanent refusal) because the retry was skipped for admins, though the
// membership check below it applies to admins too.

const { requireSupervisorOrAdmin, requireSectionEdit, createClient } = vi.hoisted(() => ({
  requireSupervisorOrAdmin: vi.fn(),
  requireSectionEdit: vi.fn(),
  createClient: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdmin }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit }))
vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(), AUDIT_ACTIONS: {} }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn() }))

import { requestDdoRegen } from '../actions'

beforeEach(() => {
  vi.clearAllMocks()
  requireSectionEdit.mockResolvedValue({ ok: true, access: { isAdmin: true } })
})

describe('requestDdoRegen: scope read failure', () => {
  it('an admin with a failed detachments read gets the retry, not the access denial', async () => {
    requireSupervisorOrAdmin.mockResolvedValue({ isAdmin: true, detachmentIds: [], readFailed: true })
    expect(await requestDdoRegen('det-1', 'roster changed')).toEqual({ error: 'Could not verify your access right now. Please try again.', retryAfter: 30 })
    expect(createClient).not.toHaveBeenCalled()
  })
  it('a successful read without the detachment still denies', async () => {
    requireSupervisorOrAdmin.mockResolvedValue({ isAdmin: true, detachmentIds: ['det-2'], readFailed: false })
    expect(await requestDdoRegen('det-1', 'roster changed')).toEqual({ error: "You don't have access to this detachment." })
  })
})
