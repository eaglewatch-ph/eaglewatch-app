import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupervisorPortalAccess } from '@/lib/auth'

// Rejected-caller tests for the two augmentation actions the 2026-09-23 Codex
// review found under-gated: setAugmentationEndDate (role-only, then a
// service-role RPC) and getCloseoutComparisonAction (requireSectionEdit alone,
// which passes every non-admin). Every refusal asserts the privileged call was
// NEVER made — a returned error with the RPC already run would still be the bug.

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  sectionEdit: vi.fn(),
  sectionView: vi.fn(),
  adminSectionEdit: vi.fn(),
  rpc: vi.fn(),
  comparison: vi.fn(),
  report: { current: null as Record<string, unknown> | null },
}))

vi.mock('@/lib/auth', () => ({
  requireSupervisorOrAdmin: mocks.auth,
  // The real helper, not a stub: the scope rule is part of what is under test.
  assertDetachmentAccess: async (access: SupervisorPortalAccess, id: string | null | undefined) =>
    !!id && access.detachmentIds.includes(id),
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: mocks.sectionEdit,
  requireSectionView: mocks.sectionView,
  requireAdminSectionEdit: mocks.adminSectionEdit,
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: mocks.rpc,
    from: () => {
      const q = {
        select: () => q,
        eq: () => q,
        maybeSingle: async () => ({ data: mocks.report.current, error: null }),
        single: async () => ({ data: mocks.report.current, error: null }),
      }
      return q
    },
  }),
}))
vi.mock('@/lib/augmentation/closeout-data', () => ({ getCloseoutComparison: mocks.comparison }))
vi.mock('@/lib/augmentation/notify', () => ({ notifyReviewedAfterWrite: vi.fn(), notifyCloseoutAfterWrite: vi.fn() }))
vi.mock('@/lib/allowance/tier-crossing-orchestrator', () => ({ snapshotStandards: vi.fn(), notifyAfterIDOFWrite: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn(),
  AUDIT_ACTIONS: { augmentation: { end_date: 'end_date', tenant_jrf: 'tenant_jrf' } },
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { getCloseoutComparisonAction, setAugmentationEndDate, setAugmentationTenantJrf } from '../augmentation-actions'

function supervisor(userId: string, detachmentIds: string[]): SupervisorPortalAccess {
  return { userId, roles: ['supervisor'], isAdmin: false, isSupervisor: true, employeeId: 'e', detachmentIds, detachments: [], supervisors: [], clients: [] }
}
const admin: SupervisorPortalAccess = { userId: 'admin', roles: ['admin'], isAdmin: true, isSupervisor: false, employeeId: null, detachmentIds: ['site-a', 'site-b'], detachments: [], supervisors: [], clients: [] }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.sectionEdit.mockResolvedValue({ ok: true, access: { isAdmin: false } })
  mocks.adminSectionEdit.mockResolvedValue({ ok: true, access: { userId: 'admin', isAdmin: true } })
  mocks.rpc.mockResolvedValue({ error: null })
  mocks.comparison.mockResolvedValue({ isReduction: false })
  mocks.report.current = {
    detachment_id: 'site-a', submitted_by: 'filer', review_status: 'approved',
    report_date: '2026-09-01', tenant_name: null, jrf_signed_on: null,
  }
})

describe('setAugmentationEndDate', () => {
  it('lets the filer move the end date of their own approved report on their own site', async () => {
    mocks.auth.mockResolvedValue(supervisor('filer', ['site-a']))
    expect(await setAugmentationEndDate('r1', '2026-09-30')).toEqual({ ok: true })
    expect(mocks.rpc).toHaveBeenCalledWith('set_augmentation_report_end_date', {
      p_report_id: 'r1', p_end_date: '2026-09-30', p_actor: 'filer',
    })
  })

  it('lets an admin move any report', async () => {
    mocks.auth.mockResolvedValue(admin)
    mocks.report.current = { detachment_id: 'site-z', submitted_by: 'someone', review_status: 'pending' }
    expect(await setAugmentationEndDate('r1', '2026-09-30')).toEqual({ ok: true })
    expect(mocks.rpc).toHaveBeenCalledOnce()
  })

  it('REJECTS a co-supervisor of the same site who did not file it', async () => {
    mocks.auth.mockResolvedValue(supervisor('co-supervisor', ['site-a']))
    expect(await setAugmentationEndDate('r1', '2027-12-31')).toEqual({
      error: 'You can only change the end date of a report you filed.',
    })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('REJECTS a supervisor of another site holding a report id', async () => {
    mocks.auth.mockResolvedValue(supervisor('stranger', ['site-b']))
    expect(await setAugmentationEndDate('r1', '2027-12-31')).toHaveProperty('error')
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('REJECTS the filer once they are no longer assigned to the site', async () => {
    mocks.auth.mockResolvedValue(supervisor('filer', ['site-b']))
    expect(await setAugmentationEndDate('r1', '2027-12-31')).toEqual({
      error: 'You are not assigned to this detachment.',
    })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it.each(['completed', 'rejected'])('REJECTS a %s report — even for an admin', async (status) => {
    mocks.auth.mockResolvedValue(admin)
    mocks.report.current = { detachment_id: 'site-a', submitted_by: 'filer', review_status: status }
    expect(await setAugmentationEndDate('r1', '2027-12-31')).toEqual({
      error: 'This report is already closed — its end date can no longer change.',
    })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('REJECTS an unknown report id', async () => {
    mocks.auth.mockResolvedValue(admin)
    mocks.report.current = null
    expect(await setAugmentationEndDate('nope', '2026-09-30')).toEqual({ error: 'Report not found' })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('REJECTS a read-only admin before reading anything', async () => {
    mocks.auth.mockResolvedValue(admin)
    mocks.sectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    expect(await setAugmentationEndDate('r1', '2026-09-30')).toEqual({ error: 'Read-only access for your classification' })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })
})

describe('getCloseoutComparisonAction', () => {
  it('serves an admin who can view reports-admin', async () => {
    mocks.sectionView.mockResolvedValue({ ok: true, access: { isAdmin: true } })
    expect(await getCloseoutComparisonAction('r1')).toEqual({ data: { isReduction: false } })
    expect(mocks.comparison).toHaveBeenCalledWith('r1')
  })

  it('REJECTS any non-admin session (guard, supervisor) — the view gate passes them through', async () => {
    mocks.sectionView.mockResolvedValue({ ok: true, access: { isAdmin: false } })
    expect(await getCloseoutComparisonAction('r1')).toEqual({ error: 'Forbidden: admin role required' })
    expect(mocks.comparison).not.toHaveBeenCalled()
  })

  it('REJECTS an admin whose classification cannot view the section', async () => {
    mocks.sectionView.mockResolvedValue({ ok: false, error: 'Your classification does not have access to this section' })
    expect(await getCloseoutComparisonAction('r1')).toHaveProperty('error')
    expect(mocks.comparison).not.toHaveBeenCalled()
  })

  it('REJECTS a signed-out caller', async () => {
    mocks.sectionView.mockResolvedValue({ ok: false, error: 'Not signed in' })
    expect(await getCloseoutComparisonAction('r1')).toEqual({ error: 'Not signed in' })
    expect(mocks.comparison).not.toHaveBeenCalled()
  })
})

describe('setAugmentationTenantJrf', () => {
  it('lets an admin correct both fields on a report of any status', async () => {
    mocks.report.current = { report_date: '2026-09-01', tenant_name: 'Old Co', jrf_signed_on: null }
    expect(await setAugmentationTenantJrf('r1', 'BDO', '2026-09-10')).toEqual({
      ok: true, tenantName: 'BDO', jrfSignedOn: '2026-09-10',
    })
    expect(mocks.rpc).toHaveBeenCalledWith('set_augmentation_report_tenant_jrf', {
      p_report_id: 'r1', p_tenant_name: 'BDO', p_jrf_signed_on: '2026-09-10', p_actor: 'admin',
    })
  })

  it('normalizes a blank tenant to null before calling the RPC', async () => {
    expect(await setAugmentationTenantJrf('r1', '   ', '')).toEqual({
      ok: true, tenantName: null, jrfSignedOn: null,
    })
    expect(mocks.rpc).toHaveBeenCalledWith('set_augmentation_report_tenant_jrf', {
      p_report_id: 'r1', p_tenant_name: null, p_jrf_signed_on: null, p_actor: 'admin',
    })
  })

  // P3-1: audit "before" comes from the RPC's own row-locked return, not the
  // pre-read snapshot above (report.current.tenant_name is deliberately
  // different from what the RPC reports here, to prove which one wins).
  it('logs the audit "before" from the RPC\'s returned prior values, not the pre-read', async () => {
    mocks.report.current = { report_date: '2026-09-01', tenant_name: 'Stale Pre-Read', jrf_signed_on: null }
    mocks.rpc.mockResolvedValue({
      data: [{ prev_tenant_name: 'Row-Locked Truth', prev_jrf_signed_on: '2026-08-01', idof_entry_id: 'idof-1', synced_line: true }],
      error: null,
    })
    const { logAuditEvent } = await import('@/lib/audit-log')
    await setAugmentationTenantJrf('r1', 'BDO', '2026-09-10')
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({
        before: { tenantName: 'Row-Locked Truth', jrfSignedOn: '2026-08-01' },
        after: { tenantName: 'BDO', jrfSignedOn: '2026-09-10' },
        idofEntryId: 'idof-1',
        postAssignmentAfter: 'BDO',
      }),
    }))
  })

  it('omits postAssignmentAfter when the RPC did not sync a linked line', async () => {
    mocks.rpc.mockResolvedValue({
      data: [{ prev_tenant_name: null, prev_jrf_signed_on: null, idof_entry_id: null, synced_line: false }],
      error: null,
    })
    const { logAuditEvent } = await import('@/lib/audit-log')
    await setAugmentationTenantJrf('r1', 'BDO', '')
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ idofEntryId: null }),
    }))
    const call = (logAuditEvent as ReturnType<typeof vi.fn>).mock.calls[0][0]
    expect(call.metadata).not.toHaveProperty('postAssignmentAfter')
  })

  it('REJECTS a non-admin (requireAdminSectionEdit fails) before reading anything', async () => {
    mocks.adminSectionEdit.mockResolvedValue({ ok: false, error: 'Forbidden: admin role required' })
    expect(await setAugmentationTenantJrf('r1', 'BDO', '')).toEqual({ error: 'Forbidden: admin role required' })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('REJECTS a read-only admin before reading anything', async () => {
    mocks.adminSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    expect(await setAugmentationTenantJrf('r1', 'BDO', '')).toEqual({ error: 'Read-only access for your classification' })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('REJECTS an unknown report id', async () => {
    mocks.report.current = null
    expect(await setAugmentationTenantJrf('nope', 'BDO', '')).toEqual({ error: 'Report not found' })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('REJECTS an over-length tenant name before calling the RPC', async () => {
    expect(await setAugmentationTenantJrf('r1', 'x'.repeat(121), '')).toHaveProperty('error')
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('REJECTS a JRF date before 2000-01-01 before calling the RPC', async () => {
    expect(await setAugmentationTenantJrf('r1', 'BDO', '1999-12-31')).toHaveProperty('error')
    expect(mocks.rpc).not.toHaveBeenCalled()
  })
})
