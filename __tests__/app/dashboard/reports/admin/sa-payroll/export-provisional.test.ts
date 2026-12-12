// The CSV export must carry the same provisional draft totals the page computes
// (the stored bucket columns are only written at Submit, so a draft otherwise
// exports as "not computed" with no hours, no open duties and no "On duty now
// since"). This drives the REAL exportSaPayrollRows -> shared provisional helper
// -> real batch ledger loader against a scripted supabase; only the row loader,
// the annotation pass and the gates' inputs are stubbed.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fakeSupabase } from '@/lib/soundoff/__tests__/fake-supabase'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

const ADMIN = {
  userId: 'user-1', roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: true,
  classifications: ['operations'], isActive: true, managerClassifications: [], restrictions: new Set(),
}
vi.mock('@/lib/admin-rbac/access', async (orig) => ({
  ...(await orig<typeof import('@/lib/admin-rbac/access')>()),
  getAdminAccess: vi.fn(async () => ADMIN),
}))

const ok = (data: unknown) => ({ data, error: null })
const PERIOD = { period_start: '2026-05-01', period_end: '2026-05-15' }
// sa-1 Started 1h before "now" (on duty now); sa-2 Started 3 days before (a real open duty).
const NOW = '2026-05-10T10:00:00+08:00'
const SA1_START = '2026-05-10T09:00:00+08:00'
const SA2_START = '2026-05-07T07:00:00+08:00'

let db: unknown
function world(soundoffs: unknown[]) {
  return fakeSupabase({
    tables: {
      sa_inspections_sp: { select: ok([]) },
      sa_inspections_planet_sports_sp: { select: ok([]) },
      sa_inspections_det: { select: ok([]) },
      sa_inspections_planet_sports_det: { select: ok([]) },
      sa_other_activities: { select: ok([]) },
      sa_critical_incidents: { select: ok([]) },
      sa_soundoffs: { select: ok(soundoffs) },
      dtr_entries: { select: ok([]) },
      app_settings: { select: ok([]) },
    } as never,
  }).client as never
}
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => db) }))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => false, createAdminClient: () => { throw new Error('unused') } }))

const loadAllForExport = vi.fn()
vi.mock('@/app/dashboard/reports/admin/sa-payroll/queue-loader', () => ({ loadAllForExport: (...a: unknown[]) => loadAllForExport(...a) }))
vi.mock('@/lib/sa-payroll/queue-annotations', () => ({ annotateQueueRows: vi.fn(async () => new Map()) }))

import { exportSaPayrollRows } from '@/app/dashboard/reports/admin/sa-payroll/export-actions'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(NOW))
  db = world([
    { id: 's1', sa_id: 'sa-1', submitted_at: SA1_START, type: 'start', status: 'on_duty', shift: 'DS' },
    { id: 's2', sa_id: 'sa-2', submitted_at: SA2_START, type: 'start', status: 'on_duty', shift: 'DS' },
  ])
  loadAllForExport.mockReset()
  loadAllForExport.mockResolvedValue([
    { id: 'd1', sa_id: 'sa-1', queue_status: 'draft', submitted_at: null, ...PERIOD },
    { id: 'd2', sa_id: 'sa-2', queue_status: 'draft', submitted_at: null, ...PERIOD },
    { id: 'p1', sa_id: 'sa-1', queue_status: 'pending', submitted_at: '2026-05-16T00:00:00Z', ...PERIOD },
  ])
})
afterEach(() => vi.useRealTimers())

describe('exportSaPayrollRows attaches provisional totals to drafts', () => {
  it('a draft carries its computed totals incl. onDutyNowAt and the open-duty count; a submitted row stays null', async () => {
    const rows = (await exportSaPayrollRows({})) as unknown as Array<{ id: string; provisional: Record<string, unknown> | null }>
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]))

    expect(byId.d1.provisional).toMatchObject({ openDuties: 0, onDutyNowAt: SA1_START })
    expect(byId.d2.provisional).toMatchObject({ openDuties: 1, onDutyNowAt: null })
    for (const k of ['mcdo', 'operation', 'admin', 'total']) expect(typeof byId.d1.provisional![k]).toBe('number')
    expect(byId.p1.provisional).toBeNull()
  })

  // The non-strict batch loader swallows a failed source read to zero rows. Without the
  // incompleteness check the draft would export as a CLEAN provisional figure (0 open
  // duties, no "On duty now since", understated hours) instead of "not computed".
  it('one failed source read (sa_soundoffs) makes the affected drafts export as not computed, not as a wrong figure', async () => {
    const failing = fakeSupabase({
      tables: {
        sa_inspections_sp: { select: ok([]) },
        sa_inspections_planet_sports_sp: { select: ok([]) },
        sa_inspections_det: { select: ok([]) },
        sa_inspections_planet_sports_det: { select: ok([]) },
        sa_other_activities: { select: ok([]) },
        sa_critical_incidents: { select: ok([]) },
        sa_soundoffs: { select: { data: null, error: { message: 'boom' } } },
        dtr_entries: { select: ok([]) },
        app_settings: { select: ok([]) },
      } as never,
    }).client as never
    db = failing
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const rows = (await exportSaPayrollRows({})) as unknown as Array<{ id: string; provisional: unknown }>
    expect(err).toHaveBeenCalled()
    expect(Object.fromEntries(rows.map((r) => [r.id, r.provisional]))).toEqual({ d1: null, d2: null, p1: null })
    err.mockRestore()
  })

  it('a throwing ledger pass does not fail the export: drafts export as not computed', async () => {
    db = { from: () => { throw new Error('boom') } }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const rows = (await exportSaPayrollRows({})) as unknown as Array<{ id: string; provisional: unknown }>
    expect(rows.map((r) => r.provisional)).toEqual([null, null, null])
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})
