import { describe, it, expect, vi, beforeEach } from 'vitest'

// submitGuardMovement gates on reports-supervisor and leaves submitMovement's inner gate on its default
// (Deployment edit: an admin filing here applies the movement at once, so the key follows the data).
// Allow: an editor of reports-supervisor reaches submitMovement WITHOUT gatedBy. Deny: a reports-supervisor
// read-only admin never reaches it.

const { requireSectionEdit, requireSupervisorOrAdmin, assertDetachmentAccess, submitMovement } = vi.hoisted(() => ({
  requireSectionEdit: vi.fn(),
  requireSupervisorOrAdmin: vi.fn(),
  assertDetachmentAccess: vi.fn(),
  submitMovement: vi.fn(),
}))

vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit }))
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdmin, assertDetachmentAccess }))
vi.mock('@/lib/movements/submit', () => ({ submitMovement }))

import { submitGuardMovement } from '../movement-actions'

const fd = () => { const f = new FormData(); f.set('detachmentId', 'det-1'); return f }

beforeEach(() => {
  vi.clearAllMocks()
  requireSupervisorOrAdmin.mockResolvedValue({ isAdmin: true, detachmentIds: ['det-1'] })
  assertDetachmentAccess.mockResolvedValue(true)
  submitMovement.mockResolvedValue({ ok: true, id: 'mv-1', isDuplicate: false })
})

describe('submitGuardMovement', () => {
  it('allows a reports-supervisor editor and calls submitMovement without gatedBy', async () => {
    requireSectionEdit.mockResolvedValue({ ok: true, access: { isAdmin: true } })
    const res = await submitGuardMovement(fd())
    expect(requireSectionEdit).toHaveBeenCalledWith('reports-supervisor')
    // Failure caught: the roster stops forwarding the caller's detachment scope, so every supervisor back-to-duty filing is refused.
    expect(submitMovement).toHaveBeenCalledWith(expect.anything(), { audience: 'supervisor', supervisorScopeIds: ['det-1'] })
    expect(res).toMatchObject({ ok: true })
  })

  it('denies a read-only reports-supervisor admin before submitMovement', async () => {
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    const res = await submitGuardMovement(fd())
    expect(res).toEqual({ ok: false, error: 'Read-only access for your classification' })
    expect(submitMovement).not.toHaveBeenCalled()
  })

  // Failure caught: an admin filing from the roster got canOverride: true, but this surface has no reason box (a dead end).
  it('an expired-licence refusal never reports canOverride here and points the admin to Deployment', async () => {
    requireSectionEdit.mockResolvedValue({ ok: true, access: { isAdmin: true } })
    submitMovement.mockResolvedValue({
      ok: false, error: 'Licence expired on 5 Mar 2026', licenceBlocked: { state: 'expired', date: '2026-03-05', canOverride: true },
    })
    const res = await submitGuardMovement(fd())
    expect(res).toEqual({
      ok: false,
      error: 'Licence expired on 5 Mar 2026. To file it with a reason, use Deployment.',
      licenceBlocked: { state: 'expired', date: '2026-03-05', canOverride: false },
    })
  })

  // #2672. Failure caught: a supervisor whose detachment_supervisors read errored (detachmentIds [] only because nothing was read) was
  // told "You are not assigned to this detachment." (a permanent refusal) for a transient failure. A successful read still denies.
  it('a failed scope read says try again; a successful read with no assignment still denies', async () => {
    requireSectionEdit.mockResolvedValue({ ok: true, access: { isAdmin: false } })
    requireSupervisorOrAdmin.mockResolvedValue({ isAdmin: false, detachmentIds: [], readFailed: true })
    expect(await submitGuardMovement(fd())).toEqual({ ok: false, error: 'Could not verify your access right now. Please try again.', retryAfter: 30 })
    requireSupervisorOrAdmin.mockResolvedValue({ isAdmin: false, detachmentIds: [] })
    assertDetachmentAccess.mockResolvedValue(false)
    expect(await submitGuardMovement(fd())).toEqual({ ok: false, error: 'You are not assigned to this detachment.' })
    expect(submitMovement).not.toHaveBeenCalled()
  })

  // Failure caught: an admin whose detachments-list read failed was refused "not assigned" (permanent) because the retry skipped admins,
  // though the membership check applies to admins too.
  it('an admin with a failed detachments read says try again, not "not assigned"', async () => {
    requireSectionEdit.mockResolvedValue({ ok: true, access: { isAdmin: true } })
    requireSupervisorOrAdmin.mockResolvedValue({ isAdmin: true, detachmentIds: [], readFailed: true })
    expect(await submitGuardMovement(fd())).toEqual({ ok: false, error: 'Could not verify your access right now. Please try again.', retryAfter: 30 })
    expect(submitMovement).not.toHaveBeenCalled()
  })
})
