// Owner decision 2026-10-01: the remaining SA-payroll admin actions follow PR S's
// rule. Nudge / pending recount / CSV export / delete are admin-only; the writes
// also need reports-admin EDIT and (delete) never the caller's own DMC. The real
// lib/admin-rbac/require.ts runs here — only the access snapshot is mocked — so
// "a supervisor passes requireSectionEdit" is exercised, not assumed.
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => {}), AUDIT_ACTIONS: { sa_payroll: { bulk_reviewed: 'x', nudged: 'y' } } }))

const rateGate = vi.fn(async (..._a: unknown[]) => ({ allowed: false }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: (...a: unknown[]) => rateGate(...a),
  rateLimitError: () => ({ message: 'PAST_GATE' }),
}))

// The OLD role axis admits any supervisor — keep it permissive so only the new gate can refuse.
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdmin: vi.fn(async () => ({ userId: 'user-1' })) }))

type Access = {
  userId: string; roles: string[]; isSuperAdmin: boolean; isDepartmentManager: boolean; isAdmin: boolean
  classifications: string[]; isActive: boolean; managerClassifications: string[]; restrictions: Set<string>
}
const mk = (o: Partial<Access>): Access => ({
  userId: 'user-1', roles: [], isSuperAdmin: false, isDepartmentManager: false, isAdmin: false,
  classifications: [], isActive: true, managerClassifications: [], restrictions: new Set(), ...o,
})
const SUPERVISOR = mk({ roles: ['supervisor', 'security_assistant'] })
const ADMIN_EDIT = mk({ roles: ['admin'], isAdmin: true, classifications: ['operations'] })
const ADMIN_READONLY = mk({
  roles: ['admin'], isAdmin: true, classifications: ['accounting'],
  restrictions: new Set(['accounting:reports-admin:write']),
})
const ADMIN_NO_VIEW = mk({
  roles: ['admin'], isAdmin: true, classifications: ['accounting'],
  restrictions: new Set(['accounting:reports-admin:all']),
})
let access: Access | null
vi.mock('@/lib/admin-rbac/access', async (orig) => ({
  ...(await orig<typeof import('@/lib/admin-rbac/access')>()),
  getAdminAccess: vi.fn(async () => access),
}))

type Own = { ok: true; ids: Set<string> } | { ok: false }
let own: Own = { ok: true, ids: new Set(['emp-1']) }
vi.mock('@/lib/sa-payroll/own-employees', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/own-employees')>()),
  loadOwnEmployeeIds: vi.fn(async () => own),
}))

vi.mock('@/lib/sa-payroll/queue-annotations', () => ({ annotateQueueRows: vi.fn(async () => new Map()) }))

const exportLoad = vi.fn(async (..._a: unknown[]) => [{ id: 'row-1' }])
vi.mock('@/app/dashboard/reports/admin/sa-payroll/queue-loader', () => ({
  VIEW: 'v_sa_payroll_dmc_rows',
  loadAllForExport: (...a: unknown[]) => exportLoad(...a),
}))

let dmcRow: { sa_id: string } | null
let deleteCalls = 0
let viewQueries = 0
let viewRows: { id: string }[] = []
let ownDmcRows: { id: string }[] = []
// A chainable, awaitable query stand-in; named terminals can be overridden.
function query(overrides: Record<string, unknown> = {}): any {
  const proxy: any = new Proxy(function () {}, {
    get: (_t, p: string) => {
      if (p === 'then') return (res: (v: unknown) => void) => res({ count: 7, data: viewRows, error: null })
      if (p in overrides) return overrides[p]
      return () => proxy
    },
    apply: () => proxy,
  })
  return proxy
}
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: vi.fn((table: string) => {
      if (table === 'v_sa_payroll_dmc_rows') viewQueries++
      return {
        select: vi.fn(() => query({
          maybeSingle: async () => ({ data: dmcRow }),
          // pre-fix deleteSAPayroll read the caller's role off profiles
          single: async () => ({ data: { roles: access?.roles ?? [] } }),
        })),
        delete: vi.fn(() => ({ eq: vi.fn(async () => { deleteCalls++; return { error: null } }) })),
      }
    }),
  })),
}))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: vi.fn(() => true), createAdminClient: vi.fn(() => ({
  // resolveDecidableIds reads the admin's own DMCs through the service role.
  from: () => ({ select: () => ({ in: async () => ({ data: ownDmcRows, error: null }) }) }),
})) }))

import { nudgeSaAboutDmc, nudgeSaAllOwed, recountSaPayrollSelection } from '@/app/dashboard/reports/admin/sa-payroll/queue-actions'
import { exportSaPayrollRows } from '@/app/dashboard/reports/admin/sa-payroll/export-actions'
import { deleteSAPayroll } from '@/app/dashboard/reports/admin/sa-payroll/actions'

const REFUSED = /Only admins|Read-only access|does not have access|Not signed in/i

beforeEach(() => {
  rateGate.mockClear(); exportLoad.mockClear()
  deleteCalls = 0; viewQueries = 0; viewRows = []; ownDmcRows = []
  dmcRow = { sa_id: 'emp-2' }
  own = { ok: true, ids: new Set(['emp-1']) }
  access = ADMIN_EDIT
})

describe('nudge (queue + compliance)', () => {
  for (const [label, run] of [
    ['nudgeSaAboutDmc', () => nudgeSaAboutDmc('dmc-2')],
    ['nudgeSaAllOwed', () => nudgeSaAllOwed('emp-2')],
  ] as const) {
    it(`${label}: refuses a non-admin supervisor before any rate-limit or read`, async () => {
      access = SUPERVISOR
      expect(await run()).toMatchObject({ ok: false, error: expect.stringMatching(REFUSED) })
      expect(rateGate).not.toHaveBeenCalled()
      expect(viewQueries).toBe(0)
    })
    it(`${label}: refuses an admin without reports-admin edit`, async () => {
      access = ADMIN_READONLY
      expect(await run()).toMatchObject({ ok: false, error: expect.stringMatching(REFUSED) })
      expect(rateGate).not.toHaveBeenCalled()
    })
    it(`${label}: an admin with edit gets past the gate`, async () => {
      access = ADMIN_EDIT
      expect(await run()).toEqual({ ok: false, error: 'PAST_GATE' })
      expect(rateGate).toHaveBeenCalledTimes(1)
    })
  }
})

describe('select-all recount (bulk-select helper)', () => {
  const SEL = { mode: 'filter' as const, filter: {}, excludedIds: [] as string[] }
  it('rejects and queries nothing for a non-admin supervisor', async () => {
    access = SUPERVISOR
    await expect(recountSaPayrollSelection(SEL)).rejects.toThrow(REFUSED)
    expect(viewQueries).toBe(0)
  })
  it('rejects for an admin without edit', async () => {
    access = ADMIN_READONLY
    await expect(recountSaPayrollSelection(SEL)).rejects.toThrow(REFUSED)
    expect(viewQueries).toBe(0)
  })
  it('counts the resolved rows (pending, minus the admin own DMCs) for an admin with edit', async () => {
    viewRows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }]
    ownDmcRows = [{ id: 'c' }]
    expect(await recountSaPayrollSelection(SEL)).toBe(3)
    expect(viewQueries).toBe(1)
  })
})

describe('CSV export', () => {
  it('refuses a non-admin supervisor', async () => {
    access = SUPERVISOR
    await expect(exportSaPayrollRows({})).rejects.toThrow()
    expect(exportLoad).not.toHaveBeenCalled()
  })
  it('refuses an admin who cannot VIEW reports-admin', async () => {
    access = ADMIN_NO_VIEW
    await expect(exportSaPayrollRows({})).rejects.toThrow()
    expect(exportLoad).not.toHaveBeenCalled()
  })
  it('exports for an admin with view (read-only classification is enough)', async () => {
    access = ADMIN_READONLY
    expect(await exportSaPayrollRows({})).toMatchObject([{ id: 'row-1' }])
  })
})

describe('delete DMC', () => {
  it('refuses a non-admin supervisor', async () => {
    access = SUPERVISOR
    expect((await deleteSAPayroll('dmc-2')).error).toMatch(REFUSED)
    expect(deleteCalls).toBe(0)
  })
  it('refuses an admin without reports-admin edit', async () => {
    access = ADMIN_READONLY
    expect((await deleteSAPayroll('dmc-2')).error).toMatch(REFUSED)
    expect(deleteCalls).toBe(0)
  })
  it("refuses an admin's OWN DMC", async () => {
    dmcRow = { sa_id: 'emp-1' }
    expect((await deleteSAPayroll('dmc-1')).error).toMatch(/own payroll/)
    expect(deleteCalls).toBe(0)
  })
  it('fails closed when the own-record lookup errors', async () => {
    own = { ok: false }
    expect((await deleteSAPayroll('dmc-2')).error).toMatch(/Could not confirm/)
    expect(deleteCalls).toBe(0)
  })
  it("deletes another SA's DMC for an admin with edit", async () => {
    await deleteSAPayroll('dmc-2')
    expect(deleteCalls).toBe(1)
  })
})
