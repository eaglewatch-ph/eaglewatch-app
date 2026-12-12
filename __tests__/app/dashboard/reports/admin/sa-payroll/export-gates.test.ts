// Export gates (Task 7): the SA-payroll CSV exports re-gate themselves (a server action is its own POST endpoint).
// The real lib/admin-rbac/require.ts runs; only the access snapshot is mocked. exportComplianceRows is in GATED (Task 9).
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { memorySupabase } from '@/__tests__/lib/sa-payroll/helpers/memory-supabase'
import { twinRows } from '@/__tests__/lib/sa-payroll/helpers/sa-windows'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))

type Access = {
  userId: string; roles: string[]; isSuperAdmin: boolean; isDepartmentManager: boolean; isAdmin: boolean
  classifications: string[]; isActive: boolean; managerClassifications: string[]; restrictions: Set<string>
}
const mk = (o: Partial<Access>): Access => ({
  userId: 'user-1', roles: [], isSuperAdmin: false, isDepartmentManager: false, isAdmin: false,
  classifications: [], isActive: true, managerClassifications: [], restrictions: new Set(), ...o,
})
const SUPERVISOR = mk({ roles: ['supervisor', 'security_assistant'] })
const SA = mk({ roles: ['security_assistant'] })
const ADMIN_VIEW = mk({ roles: ['admin'], isAdmin: true, classifications: ['operations'] })
const ADMIN_READONLY = mk({ roles: ['admin'], isAdmin: true, classifications: ['accounting'], restrictions: new Set(['accounting:reports-admin:write']) })
const ADMIN_NO_VIEW = mk({ roles: ['admin'], isAdmin: true, classifications: ['accounting'], restrictions: new Set(['accounting:reports-admin:all']) })
let access: Access | null
vi.mock('@/lib/admin-rbac/access', async (orig) => ({
  ...(await orig<typeof import('@/lib/admin-rbac/access')>()),
  getAdminAccess: vi.fn(async () => access),
}))
let reads = 0
const world = memorySupabase({
  detachment_supervisors: [{ position: 'Security Assistant', employees: { id: 'sa-1', full_name: 'Ana', user_id: null, employee_type: 'sa', status: 'on_duty' } }],
  payroll_periods: twinRows(30), v_sa_payroll_dmc_rows: [], sa_soundoffs: [],
}).client
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => { reads++; return world }) }))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: vi.fn(() => false), createAdminClient: vi.fn(() => ({})) }))

import { exportOpenDutyRows, exportComplianceRows } from '@/app/dashboard/reports/admin/sa-payroll/export-actions'

const GATED: [string, () => Promise<unknown>][] = [
  ['exportOpenDutyRows', () => exportOpenDutyRows({})],
  ['exportComplianceRows', () => exportComplianceRows({})],
]

beforeEach(() => { reads = 0; access = ADMIN_VIEW })

describe.each(GATED)('%s gate', (_name, run) => {
  it('signed out → throws, no read', async () => { access = null; await expect(run()).rejects.toThrow(); expect(reads).toBe(0) })
  it('a plain SA → throws Forbidden, no read', async () => { access = SA; await expect(run()).rejects.toThrow(/Forbidden/); expect(reads).toBe(0) })
  it('a non-admin supervisor → throws Forbidden, no read', async () => { access = SUPERVISOR; await expect(run()).rejects.toThrow(/Forbidden/); expect(reads).toBe(0) })
  it('an admin denied the reports-admin view → throws, no read', async () => { access = ADMIN_NO_VIEW; await expect(run()).rejects.toThrow(); expect(reads).toBe(0) })
  it('an admin with view (read-only is enough) → resolves', async () => { access = ADMIN_READONLY; await expect(run()).resolves.toBeDefined(); expect(reads).toBe(1) })
  it('an admin with edit → resolves', async () => { await expect(run()).resolves.toBeDefined() })
})
