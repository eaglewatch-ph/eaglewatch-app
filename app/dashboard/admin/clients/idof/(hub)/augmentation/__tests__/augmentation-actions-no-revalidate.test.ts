import { beforeEach, describe, expect, it, vi } from 'vitest'

// Server actions that call ANY revalidatePath make Next re-render the whole
// route in the action response; every caller of these five also router.refresh()es,
// so the route rendered twice per click. They must NOT revalidatePath.
// setAugmentationEndDate keeps its revalidate (its supervisor caller never refreshes).

const mocks = vi.hoisted(() => ({
  revalidatePath: vi.fn(),
  auth: vi.fn(),
  rpc: vi.fn(),
  comparison: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdmin: mocks.auth, assertDetachmentAccess: vi.fn(async () => true) }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: vi.fn(async () => ({ ok: true, access: { isAdmin: true } })),
  requireSectionView: vi.fn(),
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true, access: { userId: 'admin', isAdmin: true } })),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: mocks.rpc,
    from: () => {
      const row = {
        detachment_id: 'site', idof_entry_id: 'line', submitted_by: 'filer',
        review_status: 'approved', report_date: '2026-09-01', name: 'Site',
      }
      const q = {
        select: () => q,
        update: () => q,
        eq: () => q,
        // reject awaits update().eq().eq().select() directly
        then: (resolve: (v: unknown) => void) => resolve({ data: [{ id: 'r1' }], error: null }),
        single: async () => ({ data: row, error: null }),
        maybeSingle: async () => ({ data: row, error: null }),
      }
      return q
    },
  }),
}))
vi.mock('@/lib/augmentation/closeout-data', () => ({ getCloseoutComparison: mocks.comparison }))
vi.mock('@/lib/augmentation/notify', () => ({ notifyReviewedAfterWrite: vi.fn(), notifyCloseoutAfterWrite: vi.fn() }))
vi.mock('@/lib/allowance/tier-crossing-orchestrator', () => ({ snapshotStandards: vi.fn(), notifyAfterIDOFWrite: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(), AUDIT_ACTIONS: { augmentation: {} } }))
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))

import {
  approveAugmentation,
  rejectAugmentation,
  unapproveAugmentation,
  setAugmentationTenantJrf,
  closeoutAugmentation,
  setAugmentationEndDate,
} from '../augmentation-actions'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.rpc.mockResolvedValue({ data: 'line', error: null })
  mocks.comparison.mockResolvedValue({ report: { endDate: '2026-09-30' }, isReduction: false, comparison: { matchedCount: 3, plannedCount: 5 } })
  mocks.auth.mockResolvedValue({
    userId: 'admin', roles: ['admin'], isAdmin: true, isSupervisor: false, employeeId: null,
    detachmentIds: ['site'], detachments: [], supervisors: [], clients: [],
  })
})

describe('augmentation actions — no revalidatePath (callers router.refresh)', () => {
  it('approveAugmentation', async () => {
    expect(await approveAugmentation('r1')).toEqual({ ok: true })
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('rejectAugmentation', async () => {
    expect(await rejectAugmentation('r1', 'duplicate')).toEqual({ ok: true })
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('unapproveAugmentation', async () => {
    expect(await unapproveAugmentation('r1', 'filed in error')).toEqual({ ok: true })
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('setAugmentationTenantJrf', async () => {
    mocks.rpc.mockResolvedValue({ data: [{ prev_tenant_name: null, prev_jrf_signed_on: null, idof_entry_id: 'line', synced_line: false }], error: null })
    expect(await setAugmentationTenantJrf('r1', 'BDO', '2026-09-10')).toEqual({
      ok: true, tenantName: 'BDO', jrfSignedOn: '2026-09-10',
    })
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('closeoutAugmentation', async () => {
    expect(await closeoutAugmentation('r1')).toEqual({ ok: true })
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })
})

describe('setAugmentationEndDate — keeps its revalidate', () => {
  it('revalidates on success', async () => {
    expect(await setAugmentationEndDate('r1', '2026-09-30')).toEqual({ ok: true })
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/dashboard/admin/clients/idof/augmentation')
    expect(mocks.revalidatePath).toHaveBeenCalledWith('/dashboard/supervisors-portal/daily-reports')
  })
})
