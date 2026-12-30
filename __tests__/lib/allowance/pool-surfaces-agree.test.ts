import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase, type InCall } from './fake-supabase'

const h = vi.hoisted(() => ({ client: null as unknown, tiers: [] as unknown[], today: '2026-10-14' }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => h.client }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => { throw new Error('service role must not be used by allowance readers') } }))
vi.mock('@/lib/allowance/tiers', () => ({ loadActiveTiers: async () => h.tiers }))
vi.mock('@/lib/allowance/support-rates-server', () => ({ loadSupportRates: async () => ({}) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => h.today }))

import { computeAllowanceForDetachment, computeAllowanceForWrite } from '@/lib/allowance/compute'
import { getAllowanceReview } from '@/lib/allowance/review'
import { getCrossDetachmentAllowance } from '@/lib/allowance/cross-detachment'
import { rollUpByClient } from '@/lib/allowance/review-filters'

const ASOF = '2026-10-14'
const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
const idof = (det: string, ds: number, ns: number, over: Record<string, unknown> = {}) => ({
  id: `i-${det}-${over.id ?? ''}`, detachment_id: det, post_type: 'permanent', request_type: 'increase', start_date: '2024-01-01', end_date: null,
  ...Object.fromEntries(DAYS.flatMap((d) => [[`${d}_ds_count`, ds], [`${d}_ns_count`, ns]])), ...over,
})
const NAMES: Record<string, string> = { omega: 'Omega Ortigas', s36: '36th Site', s37: '37th Site', s39: '39th Site', gamma: 'Gamma', ub: 'UB', old: 'Old Annex' }
const SUBS = ['s36', 's37', 's39', 'gamma', 'ub']
const ALL = ['omega', ...SUBS]
const baseTables = () => ({
  detachments: [...ALL, 'old'].map((id) => ({ id, name: NAMES[id], client_id: 'c1', city: 'Pasig', area: 'NCR', status: 'operational',
    parent_detachment_id: id === 'omega' ? null : 'omega', end_date: id === 'old' ? '2026-09-30' : null, reliever_ratio: null, clients: { name: 'Omega Corp' } })),
  detachment_supervisors: ALL.map((d) => ({ id: `ds-${d}`, detachment_id: d, employee_id: 'dc', position: 'Detachment Commander', shift: null,
    employees: { full_name: 'Dee Cee', guard_code: 'G-1', status: 'active' }, detachments: { id: d, name: NAMES[d] } })),
  detachment_supervisor_allowance: [
    { id: 'old1', detachment_id: 's36', employee_id: 'dc', client_subsidized: '9999', agency_subsidized: null, count_override: null, standard_override: null, effective_from: '2026-01-01', effective_to: '2026-10-13' },  // closed: must not count
    { id: 'a1', detachment_id: 's36', employee_id: 'dc', client_subsidized: '2700', agency_subsidized: null, count_override: null, standard_override: null, effective_from: '2026-10-14', effective_to: null },
  ],
  idof_entries: [idof('s36', 1, 3), idof('s37', 2, 3), idof('s39', 2, 2), idof('gamma', 1, 5), idof('ub', 2, 4), idof('old', 9, 9)],   // 'old' ended 09-30: never a member today
  clients: [{ id: 'c1', name: 'Omega Corp' }],
  supervisor_profiles: [],
})
const use = (t: Record<string, unknown[]> = baseTables(), log: InCall[] = [], opts = {}) => { h.client = fakeSupabase(t as never, log, opts) }

beforeEach(() => {
  h.today = ASOF
  h.tiers = [[4, 600], [7, 1000], [11, 2000], [21, 3000], [31, 4000]].map(([threshold, amount]) => ({ version: 1, effective_from: '2024-01-01', effective_to: null, threshold, amount, per_guard_addl: 100 }))
  use()
})

describe('every surface agrees on a pooled main', () => {
  it('Supervisors tab, HR allowance review and the employee summary give the Omega DC the same figures', async () => {
    const tab = await computeAllowanceForDetachment({ detachmentId: 'omega' })
    const review = await getAllowanceReview(ASOF)
    const cross = await getCrossDetachmentAllowance('dc')
    const want = { handled: 24, standard: '3000', total_actual: 2700, excess_lacking: -300 }
    expect(tab.rows[0]).toMatchObject(want)
    expect(review.rows.find((r) => r.detachment_id === 'omega')).toMatchObject(want)
    expect(cross.rows.find((r) => r.detachment_id === 'omega')).toMatchObject(want)
    expect(tab.headcountScope).toMatchObject({ kind: 'pool-main', pooled: { ds_count: 8, ns_count: 17 } })    // the closed 9999 range and the ended 'old' sub are out
    expect(tab.rows[0]).toMatchObject({ client_subsidized: null, agency_subsidized: null })                    // inputs keep the row's OWN stored value
  })
  it('the five sub rows read "counted on main" everywhere, and the sub tab links back to the main', async () => {
    const review = await getAllowanceReview(ASOF)
    const cross = await getCrossDetachmentAllowance('dc')
    for (const s of SUBS) {
      expect(review.rows.find((r) => r.detachment_id === s)).toMatchObject({ standard: null, excess_lacking: null, total_actual: null, pool: { kind: 'counted-on-main', mainId: 'omega' } })
      expect(cross.rows.find((r) => r.detachment_id === s)?.pool?.kind).toBe('counted-on-main')
    }
    expect((await computeAllowanceForDetachment({ detachmentId: 'gamma' })).headcountScope).toEqual({ kind: 'pool-sub', mainId: 'omega', mainName: 'Omega Ortigas' })
  })
  it('the by-client roll-up still adds up: pooled Total Actual = Σ client + Σ agency attributed', async () => {
    const [c] = rollUpByClient((await getAllowanceReview(ASOF)).rows)
    expect(c.total_actual).toBe(2700)
    expect(c.total_actual).toBe(c.total_client + c.total_agency)
    expect(c.supervisor_count).toBe(1)   // one DC assigned on the main and all five subs: one person in one pool
    expect(c.detachment_count).toBe(6)
  })
  it('# Sup. keys on pool membership: a Supervisor Reliever (no allowance pooling) on the main and a sub is one more person', async () => {
    const t = baseTables()
    for (const d of ['omega', 's36']) {
      t.detachment_supervisors.push({ id: `sr-${d}`, detachment_id: d, employee_id: 'sr', position: 'Supervisor Reliever', shift: null,
        employees: { full_name: 'Es Ar', guard_code: 'G-2', status: 'active' }, detachments: { id: d, name: NAMES[d] } })
    }
    use(t)
    const { rows } = await getAllowanceReview(ASOF)
    expect(rows.filter((r) => r.employee_id === 'sr').map((r) => [r.detachment_id, r.pool ?? null, r.pool_key]).sort()).toEqual([['omega', null, 'omega'], ['s36', null, 'omega']])
    expect(rollUpByClient(rows)[0].supervisor_count).toBe(2)   // the DC + the reliever, each once
  })
})

describe('E-U2 date boundaries through the real readers', () => {
  it('PHT midnight: on Thursday 10-15 every member reads its Thursday counts (tab and review agree)', async () => {
    const t = baseTables()
    t.idof_entries = [idof('s36', 1, 3), idof('s37', 2, 3, { thu_ds_count: 20 }), idof('s39', 2, 2), idof('gamma', 1, 5), idof('ub', 2, 4)]
    t.detachment_supervisor_allowance = [{ id: 'a1', detachment_id: 's36', employee_id: 'dc', client_subsidized: '2700', agency_subsidized: null, count_override: null, standard_override: null, effective_from: '2026-10-14', effective_to: null }]
    h.today = '2026-10-15'; use(t)
    expect((await computeAllowanceForDetachment({ detachmentId: 'omega' })).headcountScope).toMatchObject({ pooled: { ds_count: 26, ns_count: 17 } })
    expect((await getAllowanceReview('2026-10-15')).rows.find((r) => r.detachment_id === 'omega')).toMatchObject({ handled: 42 })   // 43 - 1
  })
  it('an allowance range that ENDS today still counts today; one that starts tomorrow does not', async () => {
    const t = baseTables()
    t.detachment_supervisor_allowance = [
      { id: 'e', detachment_id: 's36', employee_id: 'dc', client_subsidized: '100', agency_subsidized: null, count_override: null, standard_override: null, effective_from: '2026-01-01', effective_to: '2026-10-14' },
      { id: 'f', detachment_id: 's37', employee_id: 'dc', client_subsidized: '900', agency_subsidized: null, count_override: null, standard_override: null, effective_from: '2026-10-15', effective_to: null },
    ]
    use(t)
    expect((await computeAllowanceForDetachment({ detachmentId: 'omega' })).rows[0]).toMatchObject({ total_actual: 100 })
  })
  it('E-U1: a historical review uses TODAY\'s topology: a sub that ended after the as-of date is still not in the pool', async () => {
    const review = await getAllowanceReview('2026-09-01')            // 'old' was live on 09-01 but has ended today
    expect(review.rows.find((r) => r.detachment_id === 'omega')).toMatchObject({ handled: 24, pool: { kind: 'main-pooled', pooled: { ds_count: 8, ns_count: 17 } } })
  })
  // E2 recheck P2#3: the SAME historical date through BOTH readers. 'old' ended 2026-09-30 (between the report date 09-01 and today
  // 10-14). Without `topologyDate: getRequestTodayPHT()` in compute.ts's loadAll the tab reader keeps 'old' (pooled 17 DS + 26 NS, handled
  // 42) while the HR review drops it, so this test bites on exactly that wiring.
  it('E2 recheck P2#3: computeAllowanceForDetachment(asOfDate 09-01) and getAllowanceReview(09-01) agree when a sub ended between the report date and today', async () => {
    const tab = await computeAllowanceForDetachment({ detachmentId: 'omega', asOfDate: '2026-09-01' })
    const review = (await getAllowanceReview('2026-09-01')).rows.find((r) => r.detachment_id === 'omega')
    expect(tab.headcountScope).toMatchObject({ kind: 'pool-main', pooled: { ds_count: 8, ns_count: 17 } })       // 'old' (9 DS + 9 NS) is NOT a member
    expect(tab.rows[0]).toMatchObject({ handled: 24 })
    expect(review).toMatchObject({ handled: 24, pool: { kind: 'main-pooled', pooled: { ds_count: 8, ns_count: 17 } } })
    const pick = (r: { handled: number | null; standard: string | null; total_actual: number | null; excess_lacking: number | null } | undefined) =>
      r && { handled: r.handled, standard: r.standard, total_actual: r.total_actual, excess_lacking: r.excess_lacking }
    expect(pick(tab.rows[0])).toEqual(pick(review))                                                              // identical money on both surfaces
  })
})

describe('E-R2 complete and honest HR inputs', () => {
  it('a pool member beyond row 1,000 of idof_entries still counts, on the tab AND the HR review', async () => {
    const t = baseTables()
    const filler = Array.from({ length: 1100 }, (_, i) => idof('filler', 0, 0, { id: `f${i}` }))
    t.idof_entries = [...filler, ...t.idof_entries]                  // every real line is now past row 1,000
    use(t, [], { cap: 1000 })
    expect((await computeAllowanceForDetachment({ detachmentId: 'omega' })).headcountScope).toMatchObject({ pooled: { ds_count: 8, ns_count: 17 } })
    expect((await getAllowanceReview(ASOF)).rows.find((r) => r.detachment_id === 'omega')).toMatchObject({ handled: 24 })
  })
  it.each(['idof_entries', 'detachment_supervisors', 'detachment_supervisor_allowance', 'detachments'])('a failed %s read fails the surface loudly (no partial pool)', async (table) => {
    use(baseTables(), [], { fail: table })
    await expect(computeAllowanceForDetachment({ detachmentId: 'omega' })).rejects.toThrow()
    await expect(getAllowanceReview(ASOF)).rejects.toThrow()
  })
})

describe('E-P3 tier hooks load the pool once', () => {
  it('after a write on a SUB: one IDOF read, rows for the sub AND its main, main name returned', async () => {
    const log: InCall[] = []; use(baseTables(), log)
    const r = await computeAllowanceForWrite('gamma')
    expect(r).toMatchObject({ mainId: 'omega', mainName: 'Omega Ortigas' })
    expect(new Set(r.rows.map((x) => x.detachment_id))).toEqual(new Set(['gamma', 'omega']))
    expect(log.filter((c) => c.table === 'idof_entries')).toHaveLength(1)
  })
  it('after a write on the MAIN or an unpooled detachment: only its own rows', async () => {
    expect(await computeAllowanceForWrite('omega')).toMatchObject({ mainId: null })
  })
})

describe('E-U3 portal viewer is not an admin', () => {
  // E2 recheck P3: key each table by ITS OWN column — `detachments` rows by `id`, the related tables by `detachment_id` (their `id` is a
  // supervisor/IDOF record id such as 'ds-s37', which the old `row.id ?? row.detachment_id` mistook for a detachment id and so hid nothing).
  const HIDDEN = ['s37', 's39', 'gamma', 'ub']
  const hide = (table: string, row: Record<string, unknown>) =>
    table === 'detachments' ? HIDDEN.includes(String(row.id))
    : (table === 'detachment_supervisors' || table === 'idof_entries' || table === 'detachment_supervisor_allowance') && HIDDEN.includes(String(row.detachment_id))
  const survivors = async (table: string, key: string) => {
    const { data } = await (h.client as ReturnType<typeof fakeSupabase>).from(table).select('*')
    return (data as Record<string, unknown>[]).map((r) => String(r[key])).sort()
  }
  it('with most of the pool hidden by RLS the viewer\'s own recorded money is unchanged and nothing throws', async () => {
    use(baseTables(), [], { hide })
    // Assert what the simulation really hid (otherwise the test overstates its coverage): the hidden sites vanish from EVERY table,
    // omega / s36 (and the ended 'old' site, which is not in the hidden list) remain.
    expect(await survivors('detachments', 'id')).toEqual(['old', 'omega', 's36'])
    expect(await survivors('detachment_supervisors', 'detachment_id')).toEqual(['omega', 's36'])
    expect(await survivors('idof_entries', 'detachment_id')).toEqual(['old', 's36'])
    const cross = await getCrossDetachmentAllowance('dc')
    expect(cross.rows.map((r) => r.detachment_id).sort()).toEqual(['omega', 's36'])                  // the viewer sees only the rows RLS lets through
    const mine = cross.rows.reduce((n, r) => n + (r.own_total_actual ?? 0), 0)
    expect(mine).toBe(2700)                                   // the card sums own_total_actual only, so pool visibility cannot change it
  })
  // A non-admin viewer reads only their own stored rows. Bites if the pool calculation starts using a colleague's stored row: the
  // supervisor's own card would then differ from what the admin sees for them.
  it('a colleague\'s stored allowance rows in the same pool change nothing for the viewer', async () => {
    const t = baseTables()
    for (const d of ['omega', 's36']) {
      t.detachment_supervisors.push({ id: `sx-${d}`, detachment_id: d, employee_id: 'sx', position: 'Detachment Commander', shift: null,
        employees: { full_name: 'Es Ex', guard_code: 'G-3', status: 'active' }, detachments: { id: d, name: NAMES[d] } })
      t.detachment_supervisor_allowance.push({ id: `x-${d}`, detachment_id: d, employee_id: 'sx', client_subsidized: '5000', agency_subsidized: null,
        count_override: null, standard_override: null, effective_from: '2026-10-01', effective_to: null })
    }
    const owners = async () => {
      const { data } = await (h.client as ReturnType<typeof fakeSupabase>).from('detachment_supervisor_allowance').select('*')
      return (data as Record<string, unknown>[]).map((r) => String(r.employee_id)).sort()
    }
    use(t)
    expect(await owners()).toEqual(['dc', 'dc', 'sx', 'sx'])
    const everything = await getCrossDetachmentAllowance('dc')
    use(t, [], { hide: (table: string, row: Record<string, unknown>) => table === 'detachment_supervisor_allowance' && row.employee_id !== 'dc' })
    expect(await owners()).toEqual(['dc', 'dc'])              // the simulation really hid the colleague's rows and kept the viewer's
    expect(await getCrossDetachmentAllowance('dc')).toEqual(everything)
  })
})
