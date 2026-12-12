import { describe, it, expect, vi, beforeEach } from 'vitest'

// readWaitingRequestIds: the light read behind the Corrections page's self-refresh poll. Same gate as refreshCorrectionsLists
// (admin tier + VIEW of reports-admin); canViewSection is REAL, only the snapshot reader is faked.
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
type Access = { userId: string; isAdmin: boolean; isSuperAdmin: boolean; roles: string[]; classifications: string[]; managerClassifications: string[]; isDepartmentManager: boolean; restrictions: Set<string> }
let access: Access | null
vi.mock('@/lib/admin-rbac/access', async (orig) => ({ ...(await orig<typeof import('@/lib/admin-rbac/access')>()), getAdminAccess: vi.fn(async () => access) }))
vi.mock('@/lib/audit-log', () => ({ AUDIT_ACTIONS: { sa_payroll: {} }, logAuditEvent: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(), rateLimitError: vi.fn() }))
vi.mock('@/lib/sa-payroll/corrections/gate', () => ({ requireCorrectorTier: vi.fn(), assertNotOwnRecord: vi.fn() }))
vi.mock('@/lib/sa-payroll/corrections/commit', () => ({ commitApply: vi.fn(), commitRevert: vi.fn() }))
vi.mock('@/lib/sa-payroll/corrections/apply-stored', () => ({}))
const loadWaitingIds = vi.fn()
vi.mock('@/lib/sa-payroll/corrections/pending', () => ({ requestedByOwnLogin: vi.fn(), loadWaitingIds: (...a: unknown[]) => loadWaitingIds(...a) }))
vi.mock('@/lib/sa-payroll/corrections/preview', () => ({ previewCorrection: vi.fn(), previewRevertFingerprint: vi.fn() }))
let adminAvailable = true
const adminClient = { marker: 'service-role' }
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => adminAvailable, createAdminClient: () => adminClient }))

import { readWaitingRequestIds } from '@/app/dashboard/reports/admin/sa-payroll/correction-actions'

const mk = (o: Partial<Access> = {}): Access => ({
  userId: 'u1', isAdmin: true, isSuperAdmin: false, roles: ['admin'], classifications: ['sa'], managerClassifications: [], isDepartmentManager: false, restrictions: new Set(), ...o,
})
beforeEach(() => { access = mk(); adminAvailable = true; loadWaitingIds.mockReset().mockResolvedValue({ ok: true, ids: ['a', 'b'] }) })

describe('readWaitingRequestIds', () => {
  it('an admin who can view reports-admin gets the ids, read with the service role', async () => {
    expect(await readWaitingRequestIds()).toEqual({ ids: ['a', 'b'] })
    expect(loadWaitingIds).toHaveBeenCalledWith(adminClient)
  })
  it('a VIEW-only admin may poll (read-only)', async () => {
    access = mk({ classifications: ['accounting'], restrictions: new Set(['accounting:reports-admin:write']) })
    expect(await readWaitingRequestIds()).toEqual({ ids: ['a', 'b'] })
  })
  it('signed out, non-admin, and an admin denied reports-admin: fixed error, the service role is never reached', async () => {
    for (const a of [null, mk({ isAdmin: false, roles: ['supervisor'], classifications: [] }), mk({ classifications: ['accounting'], restrictions: new Set(['accounting:reports-admin:read']) })]) {
      access = a
      expect(await readWaitingRequestIds()).toEqual({ error: 'Only admins can check the corrections lists.' })
    }
    expect(loadWaitingIds).not.toHaveBeenCalled()
  })
  it('no service role or a failed read -> a fixed error, never an empty list', async () => {
    adminAvailable = false
    expect(await readWaitingRequestIds()).toEqual({ error: "Couldn't check for new requests." })
    adminAvailable = true
    loadWaitingIds.mockResolvedValue({ ok: false })
    expect(await readWaitingRequestIds()).toEqual({ error: "Couldn't check for new requests." })
  })
})
