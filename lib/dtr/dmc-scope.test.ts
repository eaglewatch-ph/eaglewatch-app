import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() })) // dtr-scope imports it (next/headers)
const getHeadClientIds = vi.hoisted(() => vi.fn())
vi.mock('@/lib/sa-scope/head', () => ({ getHeadClientIds }))
vi.mock('@/lib/store-groups/snapshot', () => ({ loadStoreGroups: vi.fn(async () => null) }))
const loadWindows = vi.hoisted(() => vi.fn())
vi.mock('@/lib/coverage-windows', () => ({ loadViewerCoverageWindows: loadWindows }))

import { ScopeReadError } from '@/lib/export/scope-read'
import {
  resolveDmcScope, loadDmcScope, withCoverageRead, dmcPeriodBatchIds, dmcTermFloor, narrowDmcScopeToPeriod, narrowLoadedDmcScope,
  type DmcDetachment, type DmcSaAssignmentRow,
} from './dmc-scope'

const det = (id: string, over: Partial<DmcDetachment> = {}): DmcDetachment => ({
  id, name: id, store_group: 1, batch_id: null, duty_ds_end: null, duty_ns_end: null, duty_ns_start: null,
  status: 'operational', end_date: null, ...over,
})
const dets = ['d1', 'd2', 'd3'].map((id) => det(id))
const asg = (d: string, e: string, n: string): DmcSaAssignmentRow => ({ detachment_id: d, employees: { id: e, full_name: n } })
const assignments = [asg('d1', 'eA', 'Alpha'), asg('d2', 'eA', 'Alpha'), asg('d3', 'eB', 'Bravo')]
const base = { saAssignments: assignments, detachments: dets }

describe('resolveDmcScope', () => {
  it('scoped SA (sa without admin): own detachments, whatever `sa=` says', () => {
    const s = resolveDmcScope({ ...base, roles: ['sa', 'supervisor'], saEmployeeId: 'eA', saParam: 'eB' })
    expect(s.isScopedSA).toBe(true)
    expect(s.visibleIds).toEqual(['d1', 'd2'])
    expect(s.effectiveSaFilter).toBe('eA')
    expect(s.canBrowseAllStores).toBe(false)
  })
  it('scoped SA with no employee row sees nothing', () => {
    const s = resolveDmcScope({ ...base, roles: ['sa'], saEmployeeId: null, saParam: null })
    expect(s.visibleIds).toEqual([])
    expect(s.assignedDetachmentIds).toEqual([])
  })
  it('an admin-tier member who is also an SA is NOT scoped', () => {
    const s = resolveDmcScope({ ...base, roles: ['admin', 'sa'], saEmployeeId: 'eA', saParam: null })
    expect(s.isScopedSA).toBe(false)
    expect(s.isAdminTier).toBe(true)
    expect(s.visibleIds).toEqual(['d1', 'd2', 'd3'])
  })
  // Tier, not the injected admin bit: a department_manager-only / super_admin-only profile that is also an SA is
  // admin tier, so it is not scoped to its own detachments and counts as isAdminTier.
  it.each([['department_manager'], ['super_admin']])(
    'a %s-only profile that is also an SA is admin tier: NOT scoped, isAdminTier',
    (tier) => {
      const s = resolveDmcScope({ ...base, roles: [tier, 'sa'], saEmployeeId: 'eA', saParam: null })
      expect(s.isScopedSA).toBe(false)
      expect(s.isAdminTier).toBe(true)
      expect(s.canBrowseAllStores).toBe(true)
      expect(s.visibleIds).toEqual(['d1', 'd2', 'd3'])
    },
  )
  it.each([['department_manager'], ['super_admin']])(
    'a %s-only profile is isAdminTier and browses every store, ignoring head-of-client',
    (tier) => {
      const s = resolveDmcScope({ ...base, roles: [tier], saEmployeeId: null, saParam: null, isHeadOfClient: true })
      expect(s.isAdminTier).toBe(true)
      expect(s.isScopedSA).toBe(false)
      expect(s.canBrowseAllStores).toBe(true)
    },
  )
  it('admin tier browses everything and may narrow with `sa=`', () => {
    for (const roles of [['admin'], ['department_manager']]) {
      expect(resolveDmcScope({ ...base, roles, saEmployeeId: null, saParam: null }).visibleIds).toEqual(['d1', 'd2', 'd3'])
      const n = resolveDmcScope({ ...base, roles, saEmployeeId: null, saParam: 'eB' })
      expect(n.visibleIds).toEqual(['d3'])
      expect(n.effectiveSaFilter).toBe('eB')
    }
  })
  it('an unknown `sa=` for a browser is ignored (whole client), as on the page', () => {
    const s = resolveDmcScope({ ...base, roles: ['admin'], saEmployeeId: null, saParam: 'nobody' })
    expect(s.visibleIds).toEqual(['d1', 'd2', 'd3'])
    expect(s.effectiveSaFilter).toBeNull()
  })
  it('a scoped SA who exists but has NO assignment rows sees nothing (never the whole client)', () => {
    const s = resolveDmcScope({ ...base, saAssignments: [asg('d3', 'eB', 'Bravo')], roles: ['sa'], saEmployeeId: 'eA', saParam: null })
    expect(s.visibleIds).toEqual([])
    const none = resolveDmcScope({ ...base, saAssignments: [], roles: ['sa'], saEmployeeId: 'eA', saParam: null })
    expect(none.visibleIds).toEqual([])
  })
  it('lists SAs alphabetically for the dropdown', () => {
    const s = resolveDmcScope({ ...base, roles: ['admin'], saEmployeeId: null, saParam: null })
    expect(s.allSAs.map((x) => x.full_name)).toEqual(['Alpha', 'Bravo'])
  })
  it("never lets an SA's assignment outside the client's active set leak in", () => {
    const s = resolveDmcScope({
      roles: ['sa'], saEmployeeId: 'eA', saParam: null,
      saAssignments: [...assignments, asg('d-other-client', 'eA', 'Alpha')], detachments: dets,
    })
    expect(s.visibleIds).toEqual(['d1', 'd2'])
  })
})

// Row-scoped RLS: a supervisor reads only rows filed at their own detachments, so the page must not offer the whole client.
describe('resolveDmcScope — pure supervisor', () => {
  const sup = { ...base, roles: ['guard', 'supervisor'], saEmployeeId: null, ownDetachmentIds: ['d2', 'd3'] }
  it('is scoped to their own detachments and cannot browse every store', () => {
    const s = resolveDmcScope({ ...sup, saParam: null })
    expect(s.isScopedSupervisor).toBe(true)
    expect(s.isScopedSA).toBe(false)
    expect(s.canBrowseAllStores).toBe(false)
    expect(s.assignedDetachmentIds).toEqual(['d2', 'd3'])
    expect(s.visibleIds).toEqual(['d2', 'd3'])
    expect(s.effectiveSaFilter).toBeNull()
  })
  it('`sa=` cannot widen or narrow past their own stores', () => {
    expect(resolveDmcScope({ ...sup, saParam: 'eA' }).visibleIds).toEqual(['d2', 'd3'])
  })
  it('a stray head-of-client flag does not widen a non-SA', () => {
    const s = resolveDmcScope({ ...sup, saParam: null, isHeadOfClient: true })
    expect(s.visibleIds).toEqual(['d2', 'd3'])
    expect(s.canBrowseAllStores).toBe(false)
  })
  it('a supervisor with no assignment sees nothing, never the whole client', () => {
    expect(resolveDmcScope({ ...sup, ownDetachmentIds: [], saParam: null }).visibleIds).toEqual([])
    expect(resolveDmcScope({ ...sup, ownDetachmentIds: undefined, saParam: null }).visibleIds).toEqual([])
  })
  it('own stores outside this client are ignored', () => {
    expect(resolveDmcScope({ ...sup, ownDetachmentIds: ['d1', 'd-other-client'], saParam: null }).visibleIds).toEqual(['d1'])
  })
  it('an SA who is also a supervisor stays on the SA path (not a pure supervisor)', () => {
    const s = resolveDmcScope({ ...base, roles: ['guard', 'supervisor', 'sa'], saEmployeeId: 'eA', saParam: null, ownDetachmentIds: ['d3'] })
    expect(s.isScopedSupervisor).toBe(false)
    expect(s.visibleIds).toEqual(['d1', 'd2'])
  })
})

describe('resolveDmcScope — head SA', () => {
  const saBase = { ...base, roles: ['guard', 'supervisor', 'sa'], saEmployeeId: 'eA' }
  it('non-head SA: own only (unchanged)', () => {
    expect(resolveDmcScope({ ...saBase, saParam: null }).visibleIds).toEqual(['d1', 'd2'])
  })
  it('head SA, no sa=: the whole client', () => {
    const s = resolveDmcScope({ ...saBase, saParam: null, isHeadOfClient: true })
    expect(s.visibleIds).toEqual(['d1', 'd2', 'd3'])
    expect(s.assignedDetachmentIds).toBeNull()
    expect(s.isScopedSA).toBe(false)
    expect(s.canBrowseAllStores).toBe(true)
    expect(s.isAdminTier).toBe(false)
  })
  it("head SA, sa=peer: the peer's stores", () => {
    const s = resolveDmcScope({ ...saBase, saParam: 'eB', isHeadOfClient: true })
    expect(s.visibleIds).toEqual(['d3'])
    expect(s.effectiveSaFilter).toBe('eB')
  })
  it('head SA, unknown sa=: ignored, whole client', () => {
    const s = resolveDmcScope({ ...saBase, saParam: 'nobody', isHeadOfClient: true })
    expect(s.visibleIds).toEqual(['d1', 'd2', 'd3'])
    expect(s.effectiveSaFilter).toBeNull()
  })
  it('non-head SA cannot use sa=peer to escape', () => {
    const s = resolveDmcScope({ ...saBase, saParam: 'eB' })
    expect(s.visibleIds).toEqual(['d1', 'd2'])
    expect(s.effectiveSaFilter).toBe('eA')
  })
  it('isHeadOfClient without the sa role is ignored (no widening for a non-SA)', () => {
    const s = resolveDmcScope({ ...base, roles: ['guard'], saEmployeeId: null, saParam: null, isHeadOfClient: true })
    expect(s.canBrowseAllStores).toBe(false)
  })
  // A role-less viewer (an inactive profile reads as no roles) is neither scoped nor a browser: it sees NO store, never the whole client
  // (null = whole client, and the DAR context for visible stores is read with the service role).
  it.each([[[]], [['guard']]])('roles %j (no SA / supervisor / admin tier) see no store, not the whole client', (roles) => {
    const s = resolveDmcScope({ ...base, roles, saEmployeeId: null, saParam: null })
    expect(s.canBrowseAllStores).toBe(false)
    expect(s.assignedDetachmentIds).toEqual([])
    expect(s.visibleIds).toEqual([])
    expect(s.visibleDetachments).toEqual([])
    expect(s.saDetachmentIds).toEqual([])
  })
  it('a role-less viewer cannot widen with `sa=`', () => {
    const s = resolveDmcScope({ ...base, roles: [], saEmployeeId: null, saParam: 'eB' })
    expect(s.visibleIds).toEqual([])
  })
  it('the null (whole client) branch stays for the admin tier, and a scoped SA keeps their own stores', () => {
    expect(resolveDmcScope({ ...base, roles: ['admin'], saEmployeeId: null, saParam: null }).assignedDetachmentIds).toBeNull()
    expect(resolveDmcScope({ ...base, roles: ['admin'], saEmployeeId: null, saParam: null }).visibleIds).toEqual(['d1', 'd2', 'd3'])
    expect(resolveDmcScope({ ...base, roles: ['sa'], saEmployeeId: 'eA', saParam: null }).visibleIds).toEqual(['d1', 'd2'])
  })
})

// A tiny chainable fake: every builder method returns the same thenable, which resolves to the table's response.
function fakeSupabase(tables: Record<string, unknown>, calls: Array<[string, string, unknown[]]> = [], failing: string[] = []) {
  const from = (table: string) => {
    const res = failing.includes(table)
      ? { error: { message: 'boom' }, status: 500, data: null }
      : { error: null, status: 200, data: tables[table] }
    const chain: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'in', 'or', 'order']) chain[m] = (...args: unknown[]) => { calls.push([table, m, args]); return chain }
    chain.range = async () => res // paged reads (loadClosedPeriods): one short page ends the loop
    chain.single = async () => res
    // PostgREST: .maybeSingle() over more than one row is an error, over one row it is that row.
    chain.maybeSingle = async () => {
      if (!Array.isArray(res.data)) return res
      if (res.data.length > 1) return { error: { message: "multiple rows" }, status: 406, data: null }
      return { ...res, data: res.data[0] ?? null }
    }
    chain.then = (ok: (v: unknown) => unknown) => Promise.resolve(res).then(ok)
    return chain
  }
  return { from }
}
const tables = {
  clients: { id: 'c1' },
  detachment_supervisors: [
    { detachment_id: 'd1', employee_id: 'eA', employees: { id: 'eA', full_name: 'Alpha' } },
    { detachment_id: 'd3', employee_id: 'eB', employees: { id: 'eB', full_name: 'Bravo' } },
  ],
  employees: [{ user_id: 'u1', id: 'eA' }],
  detachments: dets,
}

describe('loadDmcScope — head SA', () => {
  beforeEach(() => { getHeadClientIds.mockReset() })
  const run = (roles: string[]) =>
    loadDmcScope(fakeSupabase(tables), { userId: 'u1', roles, clientName: 'McDonalds', saParam: null })

  it('an SA heading this client sees every store', async () => {
    getHeadClientIds.mockResolvedValue(['c1'])
    const s = await run(['sa'])
    expect(s.visibleIds).toEqual(['d1', 'd2', 'd3'])
    expect(s.canBrowseAllStores).toBe(true)
  })
  it("an SA heading ANOTHER client stays on their own stores", async () => {
    getHeadClientIds.mockResolvedValue(['c-other'])
    expect((await run(['sa'])).visibleIds).toEqual(['d1'])
  })
  it('a failed head lookup ([]) fails safe to own scope', async () => {
    getHeadClientIds.mockResolvedValue([])
    expect((await run(['sa'])).visibleIds).toEqual(['d1'])
  })
  it('a pure supervisor reads only their own detachment_supervisors stores, never the whole client', async () => {
    getHeadClientIds.mockResolvedValue(['c1'])
    const s = await run(['guard', 'supervisor'])
    expect(s.isScopedSupervisor).toBe(true)
    expect(s.canBrowseAllStores).toBe(false)
    // The fake ignores .eq, so the own-assignment read returns both fixture rows (d1, d3): the list comes from
    // detachment_supervisors, not from "every store of the client" (d2 is never offered).
    expect(s.visibleIds).toEqual(['d1', 'd3'])
    expect(getHeadClientIds).not.toHaveBeenCalled()
  })
  // R1-B3: the pure supervisor's own-scope lookup used to swallow a read error as [] = an empty grid and a 200 header-only export.
  it('a pure supervisor whose own employee lookup fails THROWS ScopeReadError (never an empty scope)', async () => {
    getHeadClientIds.mockResolvedValue([])
    const sb = fakeSupabase({ ...tables, detachment_supervisors: [] }, [], ['employees'])
    await expect(loadDmcScope(sb, { userId: 'u1', roles: ['supervisor'], clientName: 'McDonalds', saParam: null })).rejects.toBeInstanceOf(ScopeReadError)
  })
  // R2-F2: a login that is the primary user_id of one row AND a linked login of another matches two employee rows: the primary
  // wins (employeeForUser), exactly as the other loaders resolve it; it must not crash the page on PostgREST's multiple-rows error.
  it('a pure supervisor matching two employee rows (own + alias) resolves to the primary row stores', async () => {
    getHeadClientIds.mockResolvedValue([])
    const calls: Array<[string, string, unknown[]]> = []
    const sb = fakeSupabase({ ...tables, employees: [{ user_id: 'u-other', id: 'eZ' }, { user_id: 'u1', id: 'eA' }] }, calls)
    const s = await loadDmcScope(sb, { userId: 'u1', roles: ['supervisor'], clientName: 'McDonalds', saParam: null })
    expect(s.isScopedSupervisor).toBe(true)
    expect(calls).toContainEqual(['detachment_supervisors', 'eq', ['employee_id', 'eA']])
  })
  // #2114: the scoped-SA lookup used .maybeSingle() over the alias match, so a login that is one SA row's user_id and another's
  // linked login hit PostgREST's multiple-rows error (page error boundary / export 500). The primary row wins, as for the supervisor.
  it('a scoped SA matching two SA employee rows (own + alias) resolves to the primary row, no crash', async () => {
    getHeadClientIds.mockResolvedValue([])
    const sb = fakeSupabase({ ...tables, employees: [{ user_id: 'u-other', id: 'eZ' }, { user_id: 'u1', id: 'eA' }] })
    const s = await loadDmcScope(sb, { userId: 'u1', roles: ['sa'], clientName: 'McDonalds', saParam: null })
    expect(s.isScopedSA).toBe(true)
    expect(s.visibleIds).toEqual(['d1'])
  })
  it('a scoped SA whose employee lookup fails THROWS ScopeReadError (never an empty scope)', async () => {
    getHeadClientIds.mockResolvedValue([])
    const sb = fakeSupabase(tables, [], ['employees'])
    await expect(loadDmcScope(sb, { userId: 'u1', roles: ['sa'], clientName: 'McDonalds', saParam: null })).rejects.toBeInstanceOf(ScopeReadError)
  })
  it('does not ask for head clients when the viewer is not an SA, or is in the admin tier', async () => {
    getHeadClientIds.mockResolvedValue(['c1'])
    await run(['supervisor'])
    await run(['admin', 'sa'])
    await run(['department_manager', 'sa'])
    await run(['super_admin', 'sa'])
    expect(getHeadClientIds).not.toHaveBeenCalled()
  })
  it.each([['department_manager'], ['super_admin']])(
    'a %s-only profile that is also an SA is not scoped to its own employee row (all stores visible)',
    async (tier) => {
      getHeadClientIds.mockResolvedValue([])
      const s = await run([tier, 'sa'])
      expect(s.isScopedSA).toBe(false)
      expect(s.isAdminTier).toBe(true)
      expect(s.visibleIds).toEqual(['d1', 'd2', 'd3'])
    },
  )
})

describe('resolveDmcScope — SA picker is scoped to this client', () => {
  const foreign = [asg('d-other-client', 'eZ', 'Zulu'), asg('d-other-client', 'eA', 'Alpha')]
  it('lists only SAs with a store in this client (an other-client SA is not offered)', () => {
    const s = resolveDmcScope({ ...base, saAssignments: [...assignments, ...foreign], roles: ['admin'], saEmployeeId: null, saParam: null })
    expect(s.allSAs.map((x) => x.employee_id)).toEqual(['eA', 'eB'])
    // eA's other-client store never joins her list for this client.
    expect(s.allSAs.find((x) => x.employee_id === 'eA')?.detachment_ids).toEqual(['d1', 'd2'])
  })
  it('sa=<other-client SA> is ignored (whole client) instead of an empty grid', () => {
    const s = resolveDmcScope({ ...base, saAssignments: [...assignments, ...foreign], roles: ['admin'], saEmployeeId: null, saParam: 'eZ' })
    expect(s.effectiveSaFilter).toBeNull()
    expect(s.visibleIds).toEqual(['d1', 'd2', 'd3'])
  })
})

describe('resolveDmcScope — saDetachmentIds (the cell-card permission set both DTR pages share)', () => {
  const saBase = { ...base, roles: ['sa'], saEmployeeId: 'eA' }
  it('scoped SA: own detachments', () => {
    expect(resolveDmcScope({ ...saBase, saParam: null }).saDetachmentIds).toEqual(['d1', 'd2'])
  })
  it('scoped SA with no employee row: nothing', () => {
    expect(resolveDmcScope({ ...base, roles: ['sa'], saEmployeeId: null, saParam: null }).saDetachmentIds).toEqual([])
  })
  it('head SA: the whole client, and sa= narrows the view but not the permission', () => {
    const s = resolveDmcScope({ ...saBase, saParam: 'eB', isHeadOfClient: true })
    expect(s.visibleIds).toEqual(['d3'])
    expect(s.saDetachmentIds).toEqual(['d1', 'd2', 'd3'])
  })
  it('admin / supervisor: [] (admins are flagged by isAdminTier; supervisors have no SA write)', () => {
    for (const roles of [['admin'], ['supervisor']]) {
      expect(resolveDmcScope({ ...base, roles, saEmployeeId: null, saParam: null }).saDetachmentIds).toEqual([])
    }
  })
  it('isHeadOfClient without the sa role grants nothing', () => {
    expect(resolveDmcScope({ ...base, roles: ['supervisor'], saEmployeeId: null, saParam: null, isHeadOfClient: true }).saDetachmentIds).toEqual([])
  })
})

// --- closed stores in the DTR (historical served stores) -------------------------------------------------------------------

const closedTables = (detachments: DmcDetachment[]) => ({ ...tables, detachments })

describe('loadDmcScope — termFloor', () => {
  beforeEach(() => { getHeadClientIds.mockReset(); getHeadClientIds.mockResolvedValue([]) })

  it('without a termFloor: active statuses only (today\'s behaviour), no served-or filter', async () => {
    const calls: Array<[string, string, unknown[]]> = []
    await loadDmcScope(fakeSupabase(tables, calls), { userId: 'u1', roles: ['admin'], clientName: 'McDonalds', saParam: null })
    const det = calls.filter(([t]) => t === 'detachments')
    expect(det.some(([, m, a]) => m === 'in' && a[0] === 'status')).toBe(true)
    expect(det.some(([, m]) => m === 'or')).toBe(false)
  })

  it('with a termFloor: the served-or filter from that date, status and end_date selected', async () => {
    const calls: Array<[string, string, unknown[]]> = []
    await loadDmcScope(fakeSupabase(tables, calls), { userId: 'u1', roles: ['admin'], clientName: 'McDonalds', saParam: null, termFloor: '2026-10-01' })
    const det = calls.filter(([t]) => t === 'detachments')
    expect(det.some(([, m, a]) => m === 'or' && String(a[0]).includes('end_date.gte.2026-10-01'))).toBe(true)
    expect(det.some(([, m, a]) => m === 'in' && a[0] === 'status')).toBe(false)
    expect(String(det.find(([, m]) => m === 'select')![2][0])).toMatch(/status, end_date/)
  })

  it('returns closed stores flagged by status / end_date, and a scoped SA assigned to one sees it', async () => {
    const closed = det('d9', { status: 'terminated', end_date: '2026-10-14' })
    const t = {
      ...closedTables([det('d1'), closed]),
      detachment_supervisors: [
        { detachment_id: 'd1', employee_id: 'eA', employees: { id: 'eA', full_name: 'Alpha' } },
        { detachment_id: 'd9', employee_id: 'eA', employees: { id: 'eA', full_name: 'Alpha' } },
      ],
    }
    const s = await loadDmcScope(fakeSupabase(t), { userId: 'u1', roles: ['sa'], clientName: 'McDonalds', saParam: null, termFloor: '2026-10-01' })
    expect(s.visibleIds).toEqual(['d1', 'd9'])
    expect(s.detachments.find((d) => d.id === 'd9')).toMatchObject({ status: 'terminated', end_date: '2026-10-14' })
  })
})

describe('dmcPeriodBatchIds — the period list and default come from ACTIVE stores only', () => {
  it('an SA with active stores in batch A and a closed store in batch B gets the same batches as without the closed store', () => {
    const active = [det('d1', { batch_id: 'A' }), det('d2', { batch_id: 'A' })]
    const withClosed = [...active, det('d9', { batch_id: 'B', status: 'terminated', end_date: '2026-10-14' })]
    expect(dmcPeriodBatchIds(withClosed)).toEqual(dmcPeriodBatchIds(active))
    expect(dmcPeriodBatchIds(withClosed)).toEqual(['A'])
  })
  it('falls back to every store\'s batch only when none is active', () => {
    const closedOnly = [det('d8', { batch_id: 'B', status: 'terminated', end_date: '2026-10-14' }), det('d9', { batch_id: 'C', status: 'terminated', end_date: '2026-10-20' })]
    expect(dmcPeriodBatchIds(closedOnly).sort()).toEqual(['B', 'C'])
    expect(dmcPeriodBatchIds([])).toEqual([])
  })
  it('ignores stores with no batch', () => {
    expect(dmcPeriodBatchIds([det('d1'), det('d2', { batch_id: 'A' })])).toEqual(['A'])
  })
})

describe('dmcTermFloor', () => {
  it('no / invalid URL period: 31 days before today', () => {
    expect(dmcTermFloor(undefined, undefined, '2026-11-12')).toBe('2026-10-12')
    expect(dmcTermFloor('2026-02-30', '2026-03-01', '2026-11-12')).toBe('2026-10-12')
    expect(dmcTermFloor('2026-10-16', '2026-10-01', '2026-11-12')).toBe('2026-10-12') // reversed
  })
  it('an older valid URL period lowers it; a recent one does not raise it', () => {
    expect(dmcTermFloor('2026-09-01', '2026-09-15', '2026-11-12')).toBe('2026-09-01')
    expect(dmcTermFloor('2026-11-01', '2026-11-15', '2026-11-12')).toBe('2026-10-12')
  })
})

describe('narrowDmcScopeToPeriod', () => {
  const dets = [
    det('act', { batch_id: 'A' }),
    det('endedBefore', { status: 'terminated', end_date: '2026-09-30' }),
    det('endsInside', { status: 'terminated', end_date: '2026-10-14' }),
    det('endsOnFirst', { status: 'terminated', end_date: '2026-10-01' }),
    det('legacy', { status: 'terminated', end_date: null }),
  ]
  const assignments2 = dets.map((d) => asg(d.id, 'eA', 'Alpha'))
  const scope = () => ({
    ...resolveDmcScope({ roles: ['admin'], saEmployeeId: null, saAssignments: assignments2, detachments: dets, saParam: null }),
    detachments: dets, groupSnapshot: null,
  })

  it('keeps active stores and closed stores whose last day is inside the period; drops the rest, in all three lists', () => {
    const n = narrowDmcScopeToPeriod(scope(), [], '2026-10-01', '2026-10-15')
    expect(n.detachments.map((d) => d.id)).toEqual(['act', 'endsInside', 'endsOnFirst'])
    expect(n.visibleDetachments.map((d) => d.id)).toEqual(['act', 'endsInside', 'endsOnFirst'])
    expect(n.visibleIds).toEqual(['act', 'endsInside', 'endsOnFirst'])
  })
  it('a period entirely after the last day drops the closed store', () => {
    const n = narrowDmcScopeToPeriod(scope(), [], '2026-10-16', '2026-10-31')
    expect(n.visibleIds).toEqual(['act'])
  })
  it('a closure interval covering the whole served part of the period drops it; a partial one keeps it', () => {
    const whole = [{ detachment_id: 'endsInside', closed_from: '2026-10-01', closed_to: '2026-10-14' }]
    expect(narrowDmcScopeToPeriod(scope(), whole, '2026-10-01', '2026-10-15').visibleIds).not.toContain('endsInside')
    const part = [{ detachment_id: 'endsInside', closed_from: '2026-10-01', closed_to: '2026-10-13' }]
    expect(narrowDmcScopeToPeriod(scope(), part, '2026-10-01', '2026-10-15').visibleIds).toContain('endsInside')
  })
  it('an SA-narrowed scope stays narrowed (visibleIds is a subset of the narrowed detachments)', () => {
    const sc = {
      ...resolveDmcScope({ roles: ['admin'], saEmployeeId: null, saAssignments: [asg('act', 'eA', 'Alpha'), asg('endedBefore', 'eA', 'Alpha')], detachments: dets, saParam: 'eA' }),
      detachments: dets, groupSnapshot: null,
    }
    expect(sc.visibleIds).toEqual(['act', 'endedBefore'])
    expect(narrowDmcScopeToPeriod(sc, [], '2026-10-01', '2026-10-15').visibleIds).toEqual(['act'])
  })
})

describe('narrowLoadedDmcScope', () => {
  it('reads closures only for the closed stores (none closed = no read) and narrows', async () => {
    const calls: Array<[string, string, unknown[]]> = []
    const sb = fakeSupabase({ detachment_closures: [{ detachment_id: 'c1', closed_from: '2026-10-01', closed_to: '2026-10-31' }] }, calls)
    const mk = (ds: DmcDetachment[]) => ({
      ...resolveDmcScope({ roles: ['admin'], saEmployeeId: null, saAssignments: [], detachments: ds, saParam: null }),
      detachments: ds, groupSnapshot: null,
    })
    await narrowLoadedDmcScope(sb, mk([det('a')]), '2026-10-01', '2026-10-15')
    expect(calls.filter(([t]) => t === 'detachment_closures')).toHaveLength(0)
    const n = await narrowLoadedDmcScope(sb, mk([det('a'), det('c1', { status: 'terminated', end_date: '2026-10-14' })]), '2026-10-01', '2026-10-15')
    expect(calls.some(([t]) => t === 'detachment_closures')).toBe(true)
    expect(n.visibleIds).toEqual(['a'])
  })
})

// #2102: a covering SA / supervisor READS the covered store (grid + exports); every write / confirm / edit set stays own-sites only.
describe('withCoverageRead — read-only widening', () => {
  const win = (d: string, from: string, until: string) => ({ detachmentId: d, from, until })
  const scopeFor = (roles: string[], own: string[]) => {
    const s = resolveDmcScope({ roles, saEmployeeId: 'eA', saAssignments: assignments, detachments: dets, saParam: null, ownDetachmentIds: own })
    return { ...s, detachments: dets, groupSnapshot: null }
  }
  beforeEach(() => loadWindows.mockReset())

  it('scoped SA: adds the covered store to what is READ, never to the write set', async () => {
    loadWindows.mockResolvedValue({ ok: true, windows: [win('d3', '2026-10-10', '2026-10-12')] })
    const base = scopeFor(['sa'], [])
    expect(base.visibleIds).toEqual(['d1', 'd2'])
    const s = await withCoverageRead({}, 'u1', base, '2026-10-01', '2026-10-15')
    expect(s.visibleIds).toEqual(['d1', 'd2', 'd3'])
    expect(s.visibleDetachments.map((d) => d.id)).toEqual(['d1', 'd2', 'd3'])
    expect(s.saDetachmentIds).toEqual(['d1', 'd2'])          // button / write gate: own only
    expect(s.assignedDetachmentIds).toEqual(['d1', 'd2'])    // own assignments untouched
  })
  it('pure supervisor: the covered store is read, saDetachmentIds stays empty', async () => {
    loadWindows.mockResolvedValue({ ok: true, windows: [win('d3', '2026-10-10', '2026-10-12')] })
    const s = await withCoverageRead({}, 'u1', scopeFor(['supervisor'], ['d1']), '2026-10-01', '2026-10-15')
    expect(s.visibleIds).toEqual(['d1', 'd3'])
    expect(s.saDetachmentIds).toEqual([])
    expect(s.assignedDetachmentIds).toEqual(['d1'])
  })
  it('a window outside the period adds nothing', async () => {
    loadWindows.mockResolvedValue({ ok: true, windows: [win('d3', '2026-09-01', '2026-09-30')] })
    expect((await withCoverageRead({}, 'u1', scopeFor(['sa'], []), '2026-10-01', '2026-10-15')).visibleIds).toEqual(['d1', 'd2'])
  })
  it('a failed coverage read THROWS ScopeReadError, never the own sites (an export would be a short 200 file)', async () => {
    loadWindows.mockResolvedValue({ ok: false })
    await expect(withCoverageRead({}, 'u1', scopeFor(['sa'], []), '2026-10-01', '2026-10-15')).rejects.toBeInstanceOf(ScopeReadError)
    await expect(withCoverageRead({}, 'u1', scopeFor(['supervisor'], ['d1']), '2026-10-01', '2026-10-15')).rejects.toBeInstanceOf(ScopeReadError)
  })
  it('lists the stores reached through coverage alone (and their windows) for the service-role DAR context', async () => {
    const windows = [win('d3', '2026-10-10', '2026-10-12'), win('d1', '2026-10-05', '2026-10-06')]
    loadWindows.mockResolvedValue({ ok: true, windows })
    const s = await withCoverageRead({}, 'u1', scopeFor(['sa'], []), '2026-10-01', '2026-10-15')
    expect(s.coverageOnly).toEqual({ ids: ['d3'], windows }) // d1 is also covered but OWN: full period, not listed
    loadWindows.mockResolvedValue({ ok: true, windows: [win('d1', '2026-10-05', '2026-10-06')] })
    expect((await withCoverageRead({}, 'u1', scopeFor(['sa'], []), '2026-10-01', '2026-10-15')).coverageOnly).toBeUndefined()
  })
  it('admin tier and head SA already browse everything: no coverage read at all', async () => {
    await withCoverageRead({}, 'u1', scopeFor(['admin'], []), '2026-10-01', '2026-10-15')
    const head = { ...resolveDmcScope({ roles: ['sa'], saEmployeeId: 'eA', saAssignments: assignments, detachments: dets, saParam: null, isHeadOfClient: true }), detachments: dets, groupSnapshot: null }
    await withCoverageRead({}, 'u1', head, '2026-10-01', '2026-10-15')
    expect(loadWindows).not.toHaveBeenCalled()
  })
})
