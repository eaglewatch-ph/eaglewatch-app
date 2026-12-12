// revertIdofImport: a revert whose status write failed (rows already removed) still gets its
// audit event, flagged status_update_failed, and the client gets only { error }.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { revertRun, logAuditEvent } = vi.hoisted(() => ({ revertRun: vi.fn(), logAuditEvent: vi.fn() }))

vi.mock('server-only', () => ({}))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/audit-log', () => ({
  AUDIT_ACTIONS: { idof: { import_revert: 'idof.import_revert' } },
  logAuditEvent,
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) } }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('@/lib/idof-import/revert', () => ({ revertRun }))
vi.mock('@/lib/idof-import/parse', () => ({ parseHistoryCsv: vi.fn() }))
vi.mock('@/lib/idof-import/plan-server', () => ({ buildPlanFromRows: vi.fn(), normalizeSite: vi.fn() }))
vi.mock('@/lib/idof-import/commit', () => ({ commitPlan: vi.fn() }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: vi.fn() }))
vi.mock('@/lib/detachments/termination', () => ({
  TERMINATION_COPY: {},
  validateTerminationDate: vi.fn(),
  mapTerminationDbError: vi.fn(),
}))

import { revertIdofImport } from '../actions'

beforeEach(() => { vi.clearAllMocks() })

describe('revertIdofImport audit', () => {
  it('ok: audits the counts', async () => {
    revertRun.mockResolvedValue({ ok: true, deleted: 3, cleared: 2 })
    expect(await revertIdofImport('r1')).toEqual({ ok: true, deleted: 3, cleared: 2 })
    expect(logAuditEvent).toHaveBeenCalledWith({
      action: 'idof.import_revert', resourceType: 'idof_import_run', resourceId: 'r1',
      metadata: { deleted: 3, cleared: 2 },
    })
  })

  it('partial (status write failed): audits with status_update_failed, returns { error, statusUpdateFailed }', async () => {
    revertRun.mockResolvedValue({ error: 'could not mark', partial: { deleted: 3, cleared: 2 } })
    expect(await revertIdofImport('r1')).toEqual({ error: 'could not mark', statusUpdateFailed: true })
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
    expect(logAuditEvent).toHaveBeenCalledWith({
      action: 'idof.import_revert', resourceType: 'idof_import_run', resourceId: 'r1',
      metadata: { deleted: 3, cleared: 2, status_update_failed: true },
    })
  })

  it('plain error (nothing completed): no audit event', async () => {
    revertRun.mockResolvedValue({ error: 'Import run not found' })
    expect(await revertIdofImport('r1')).toEqual({ error: 'Import run not found' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
})
