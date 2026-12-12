// The CSV export must carry the same per-row signals the page shows. It calls the
// shared annotateQueueRows AFTER its admin + section gate (so the service-role
// audit/ledger reads are never reachable by a non-admin) and merges the result
// onto every exported row.
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

type Access = {
  userId: string; roles: string[]; isSuperAdmin: boolean; isDepartmentManager: boolean; isAdmin: boolean
  classifications: string[]; isActive: boolean; managerClassifications: string[]; restrictions: Set<string>
}
const ADMIN: Access = {
  userId: 'user-1', roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: true,
  classifications: ['operations'], isActive: true, managerClassifications: [], restrictions: new Set(),
}
const SUPERVISOR: Access = { ...ADMIN, roles: ['supervisor'], isAdmin: false }
let access: Access = ADMIN
vi.mock('@/lib/admin-rbac/access', async (orig) => ({
  ...(await orig<typeof import('@/lib/admin-rbac/access')>()),
  getAdminAccess: vi.fn(async () => access),
}))

const supabase = { marker: 'user-scoped' }
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => supabase) }))
let adminAvailable = true
const adminClient = { marker: 'service-role' }
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: vi.fn(() => adminAvailable), createAdminClient: vi.fn(() => adminClient) }))

const loadAllForExport = vi.fn(async (..._a: unknown[]) => [
  { id: 'p1', sa_id: 'sa-1', queue_status: 'pending', submitted_at: '2026-05-16T00:00:00Z' },
  { id: 'd1', sa_id: 'sa-2', queue_status: 'draft', submitted_at: null },
  { id: 'x1', sa_id: 'sa-3', queue_status: 'draft', submitted_at: null },
])
vi.mock('@/app/dashboard/reports/admin/sa-payroll/queue-loader', () => ({ loadAllForExport: (...a: unknown[]) => loadAllForExport(...a) }))

const annotateQueueRows = vi.fn()
vi.mock('@/lib/sa-payroll/queue-annotations', () => ({ annotateQueueRows: (...a: unknown[]) => annotateQueueRows(...a) }))

import { exportSaPayrollRows } from '@/app/dashboard/reports/admin/sa-payroll/export-actions'

beforeEach(() => {
  access = ADMIN
  adminAvailable = true
  loadAllForExport.mockClear()
  annotateQueueRows.mockReset()
  annotateQueueRows.mockResolvedValue(new Map<string, unknown>([
    ['p1', { verification: { kind: 'changed', storedHours: 86.5, currentHours: 91 }, refusedSubmit: null, refusalsUnavailable: false }],
    ['d1', { verification: null, refusedSubmit: { at: '2026-05-16T02:00:00Z', openDutyCount: 2, href: '/x' }, refusalsUnavailable: false }],
  ]))
})

describe('export carries the page annotations', () => {
  it('passes the service-role client, the user client and every exported row to the shared helper, and merges the result', async () => {
    const rows = (await exportSaPayrollRows({})) as unknown as Array<Record<string, unknown>>
    const [admin, session, passed] = annotateQueueRows.mock.calls[0]
    expect(admin).toBe(adminClient)
    expect(session).toBe(supabase)
    expect((passed as Array<{ id: string }>).map((r) => r.id)).toEqual(['p1', 'd1', 'x1'])
    expect(rows[0].verification).toEqual({ kind: 'changed', storedHours: 86.5, currentHours: 91 })
    expect(rows[1].refusedSubmit).toEqual({ at: '2026-05-16T02:00:00Z', openDutyCount: 2, href: '/x' })
  })
  it('without a service role the helper gets null (rows come back unknown, not clean)', async () => {
    adminAvailable = false
    await exportSaPayrollRows({})
    expect(annotateQueueRows.mock.calls[0][0]).toBeNull()
  })
  it('a row the helper has no entry for exports as unknown, never as clean/never-refused', async () => {
    const rows = (await exportSaPayrollRows({})) as unknown as Array<Record<string, unknown>>
    expect(rows[2].refusalsUnavailable).toBe(true)
    expect(rows[2].refusedSubmit).toBeNull()
  })
  it('waiting-request fields ride the same merge; an unannotated row exports as unknown, never as 0 waiting; the row SET is unchanged', async () => {
    annotateQueueRows.mockResolvedValue(new Map<string, unknown>([
      ['p1', { verification: null, refusedSubmit: null, refusalsUnavailable: false, pendingCorrections: { count: 2, href: '/c' }, pendingUnavailable: false }],
    ]))
    const rows = (await exportSaPayrollRows({})) as unknown as Array<Record<string, unknown>>
    expect(rows.map((r) => r.id)).toEqual(['p1', 'd1', 'x1'])
    expect(rows[0].pendingCorrections).toEqual({ count: 2, href: '/c' })
    expect(rows[1].pendingCorrections).toBeNull()
    expect(rows[1].pendingUnavailable).toBe(true)
  })
  it('applied-fix fields ride the same merge; an unannotated row exports as unknown, never as 0 fixes; the row SET is unchanged', async () => {
    annotateQueueRows.mockResolvedValue(new Map<string, unknown>([
      ['p1', { verification: null, refusedSubmit: null, refusalsUnavailable: false, fixesApplied: 4, fixesUnavailable: false }],
    ]))
    const rows = (await exportSaPayrollRows({})) as unknown as Array<Record<string, unknown>>
    expect(rows.map((r) => r.id)).toEqual(['p1', 'd1', 'x1'])
    expect(rows[0]).toMatchObject({ fixesApplied: 4, fixesUnavailable: false })
    for (const i of [1, 2]) expect(rows[i]).toMatchObject({ fixesApplied: 0, fixesUnavailable: true })
  })
  it('a non-admin is refused before any annotation read (service role never reached)', async () => {
    access = SUPERVISOR
    await expect(exportSaPayrollRows({})).rejects.toThrow()
    expect(loadAllForExport).not.toHaveBeenCalled()
    expect(annotateQueueRows).not.toHaveBeenCalled()
  })
})
