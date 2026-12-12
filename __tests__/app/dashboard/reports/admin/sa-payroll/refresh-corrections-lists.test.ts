import { describe, it, expect, vi, beforeEach } from 'vitest'

// refreshCorrectionsLists: the ONE end-of-flow revalidation of the Corrections page. A read-only effect gated by the admin access
// snapshot (admin tier + VIEW of reports-admin), nothing else. canViewSection is REAL; only the snapshot reader is faked.
const revalidatePath = vi.fn()
vi.mock('next/cache', () => ({ revalidatePath: (...a: unknown[]) => revalidatePath(...a) }))

type Access = { userId: string; isAdmin: boolean; isSuperAdmin: boolean; roles: string[]; classifications: string[]; managerClassifications: string[]; isDepartmentManager: boolean; restrictions: Set<string> }
let access: Access | null
vi.mock('@/lib/admin-rbac/access', async (orig) => ({
  ...(await orig<typeof import('@/lib/admin-rbac/access')>()),
  getAdminAccess: vi.fn(async () => access),
}))

// the rest of correction-actions' imports are server plumbing this action never touches
vi.mock('@/lib/audit-log', () => ({ AUDIT_ACTIONS: { sa_payroll: {} }, logAuditEvent: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(), rateLimitError: vi.fn() }))
vi.mock('@/lib/sa-payroll/corrections/gate', () => ({ requireCorrectorTier: vi.fn(), assertNotOwnRecord: vi.fn() }))
vi.mock('@/lib/sa-payroll/corrections/commit', () => ({ commitApply: vi.fn(), commitRevert: vi.fn() }))
vi.mock('@/lib/sa-payroll/corrections/apply-stored', () => ({}))
vi.mock('@/lib/sa-payroll/corrections/pending', () => ({ requestedByOwnLogin: vi.fn() }))
vi.mock('@/lib/sa-payroll/corrections/preview', () => ({ previewCorrection: vi.fn(), previewRevertFingerprint: vi.fn() }))

import { refreshCorrectionsLists } from '@/app/dashboard/reports/admin/sa-payroll/correction-actions'

const mk = (o: Partial<Access>): Access => ({
  userId: 'u1', isAdmin: true, isSuperAdmin: false, roles: ['admin'], classifications: ['sa'], managerClassifications: [], isDepartmentManager: false, restrictions: new Set(), ...o,
})

beforeEach(() => { revalidatePath.mockReset(); access = mk({}) })

describe('refreshCorrectionsLists', () => {
  it('an admin who can view reports-admin revalidates the Corrections page exactly once', async () => {
    expect(await refreshCorrectionsLists()).toEqual({ ok: true })
    expect(revalidatePath).toHaveBeenCalledTimes(1)
    expect(revalidatePath).toHaveBeenCalledWith('/dashboard/reports/admin/sa-payroll/corrections')
  })

  it('a VIEW-only admin may refresh (it is a read-only effect)', async () => {
    access = mk({ classifications: ['accounting'], restrictions: new Set(['accounting:reports-admin:write']) })
    expect(await refreshCorrectionsLists()).toEqual({ ok: true })
  })

  it('signed out, a non-admin, and an admin denied reports-admin all get a fixed error and no revalidation', async () => {
    for (const a of [null, mk({ isAdmin: false, roles: ['supervisor'], classifications: [] }), mk({ classifications: ['accounting'], restrictions: new Set(['accounting:reports-admin:read']) })]) {
      access = a
      const r = await refreshCorrectionsLists()
      expect(r).toEqual({ error: 'Only admins can refresh the corrections lists.' })
    }
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})
