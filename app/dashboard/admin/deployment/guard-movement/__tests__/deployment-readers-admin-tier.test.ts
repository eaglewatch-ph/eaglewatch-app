import { describe, it, expect, vi, beforeEach } from 'vitest'

// getRehireFlagForGuard and getTrainingWarningsForGuards read with the service-role client. canViewSection admits a
// classified non-admin (admin_classifications without an admin role), so both must additionally require the admin tier.
const h = vi.hoisted(() => ({
  getAdminAccess: vi.fn(),
  canViewSection: vi.fn(),
  canEditSection: vi.fn(),
  loadRehireFlags: vi.fn(),
  getAssignmentTrainingWarnings: vi.fn(),
  createAdminClient: vi.fn(),
}))

vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: h.getAdminAccess,
  canViewSection: h.canViewSection,
  canEditSection: h.canEditSection,
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: h.createAdminClient }))
vi.mock('@/lib/awol/rehire-flag', () => ({ loadRehireFlags: h.loadRehireFlags }))
vi.mock('@/lib/training/retro-admin', () => ({ getAssignmentTrainingWarnings: h.getAssignmentTrainingWarnings }))

// Module-level imports of actions.ts that these two readers never touch.
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/movements/duplicate', () => ({ findDuplicateMovement: vi.fn(), DUP_AUTOFLAG_NOTES: '' }))
vi.mock('@/lib/movements/submit', () => ({ submitMovement: vi.fn() }))
vi.mock('@/lib/movements/status-transitions', () => ({ transitionMovement: vi.fn(), statusForMovement: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(), rateLimitError: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ AUDIT_ACTIONS: {}, logAuditEvent: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: vi.fn(), requireSectionEdit: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn() }))

import { getRehireFlagForGuard, getTrainingWarningsForGuards } from '../actions'

const ADMIN = { isAdmin: true }
const CLASSIFIED_NON_ADMIN = { isAdmin: false }

beforeEach(() => {
  vi.clearAllMocks()
  h.getAdminAccess.mockResolvedValue(ADMIN)
  h.canViewSection.mockReturnValue(true)
  h.canEditSection.mockReturnValue(false)
  h.createAdminClient.mockReturnValue({})
  h.loadRehireFlags.mockResolvedValue(new Map())
  h.getAssignmentTrainingWarnings.mockResolvedValue(new Map())
})

describe('getRehireFlagForGuard', () => {
  it('reads the flag for an admin with deployment view', async () => {
    const r = await getRehireFlagForGuard('guard-1')
    expect(r).toMatchObject({ ok: true, flag: null })
    expect(h.loadRehireFlags).toHaveBeenCalledTimes(1)
  })

  it('refuses a classified non-admin who holds deployment view: no service-role read', async () => {
    h.getAdminAccess.mockResolvedValue(CLASSIFIED_NON_ADMIN)
    expect(await getRehireFlagForGuard('guard-1')).toEqual({ error: 'Not authorized' })
    expect(h.loadRehireFlags).not.toHaveBeenCalled()
    expect(h.createAdminClient).not.toHaveBeenCalled()
  })

  it('refuses a caller with no admin access', async () => {
    h.getAdminAccess.mockResolvedValue(null)
    h.canViewSection.mockReturnValue(false)
    expect(await getRehireFlagForGuard('guard-1')).toEqual({ error: 'Not authorized' })
    expect(h.loadRehireFlags).not.toHaveBeenCalled()
  })
})

describe('getTrainingWarningsForGuards', () => {
  it('reads warnings for an admin with deployment view', async () => {
    const r = await getTrainingWarningsForGuards(['guard-1'])
    expect(r).toEqual({ ok: true, warnings: {} })
    expect(h.getAssignmentTrainingWarnings).toHaveBeenCalledTimes(1)
  })

  it('refuses a classified non-admin who holds deployment view: no service-role read', async () => {
    h.getAdminAccess.mockResolvedValue(CLASSIFIED_NON_ADMIN)
    expect(await getTrainingWarningsForGuards(['guard-1'])).toEqual({ error: 'Not authorized' })
    expect(h.getAssignmentTrainingWarnings).not.toHaveBeenCalled()
  })

  it('refuses a caller with no admin access', async () => {
    h.getAdminAccess.mockResolvedValue(null)
    h.canViewSection.mockReturnValue(false)
    expect(await getTrainingWarningsForGuards(['guard-1'])).toEqual({ error: 'Not authorized' })
    expect(h.getAssignmentTrainingWarnings).not.toHaveBeenCalled()
  })
})
