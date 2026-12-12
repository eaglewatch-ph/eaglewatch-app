import { describe, it, expect } from 'vitest'
import { loadPoolScope } from '@/lib/allowance/pool-scope-loader'
import { allowanceKey } from '@/lib/allowance/pool-scope'
import { fakeSupabase, type InCall } from './fake-supabase'

const ASOF = '2026-10-14'
const TODAY = { topologyDate: ASOF }
const TIERS = [{ version: 1, effective_from: '2024-01-01', effective_to: null, threshold: 21, amount: 3000, per_guard_addl: 100 }]
const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
const idof = (det: string, ds: number, ns: number, id = `i-${det}`) => ({
  id, detachment_id: det, post_type: 'permanent', request_type: 'increase', start_date: '2024-01-01', end_date: null,
  ...Object.fromEntries(DAYS.flatMap((d) => [[`${d}_ds_count`, ds], [`${d}_ns_count`, ns]])),
})
const detRow = (id: string, over: Record<string, unknown> = {}) => ({
  id, name: id.toUpperCase(), parent_detachment_id: null, status: 'operational', end_date: null, reliever_ratio: null, ...over,
})
const supRow = (det: string, emp: string, position: string, status = 'active') => ({
  id: `s-${det}-${emp}`, detachment_id: det, employee_id: emp, position, shift: null,
  employees: { full_name: `Name ${emp}`, guard_code: `G-${emp}`, status },
})
const alw = (id: string, det: string, emp: string, over: Record<string, unknown> = {}) => ({
  id, detachment_id: det, employee_id: emp, client_subsidized: null, agency_subsidized: null, count_override: null, standard_override: null,
  effective_from: '2026-01-01', effective_to: null, updated_at: '2026-01-01T00:00:00Z', ...over,
})
const SUBS = Array.from({ length: 60 }, (_, i) => `sub${String(i).padStart(2, '0')}`)
const DCSELF = { employee_id: 'dc', position: 'Detachment Commander' as const, shift: null }

describe('loadPoolScope', () => {
  const tables = () => ({
    detachments: [detRow('main'), ...SUBS.map((s) => detRow(s, { parent_detachment_id: 'main' })), detRow('solo')],
    idof_entries: [idof('main', 0, 0), ...SUBS.map((s) => idof(s, 1, 1))],
    detachment_supervisors: [supRow('main', 'dc', 'Detachment Commander'), supRow('sub00', 'dc', 'Detachment Commander'), supRow('main', 'gone', 'Supervisor', 'resigned')],
    detachment_supervisor_allowance: [alw('a1', 'sub00', 'dc', { client_subsidized: '900' })],
  })

  it('opened on a SUB it loads the whole pool, chunked (no .in() over 50 ids), and the scope judges the main on the pool (E-R7)', async () => {
    const log: InCall[] = []
    const loaded = await loadPoolScope(fakeSupabase(tables(), log), ['sub00'], ASOF, TODAY)
    expect(loaded.memberIds).toHaveLength(61)                                  // main + 60 subs
    expect(Math.max(...log.map((c) => c.n))).toBeLessThanOrEqual(50)           // wide-scope rule
    for (const t of ['idof_entries', 'detachment_supervisors', 'detachment_supervisor_allowance']) {
      expect(log.filter((c) => c.table === t && c.column === 'detachment_id').reduce((n, c) => n + c.n, 0)).toBe(61)
    }
    expect(loaded.scope.headcountScope('sub00')).toEqual({ kind: 'pool-sub', mainId: 'main', mainName: 'MAIN' })
    expect(loaded.scope.headcountScope('main')).toMatchObject({ kind: 'pool-main', pooled: { ds_count: 60, ns_count: 60 } })
    // 60 subs x (1 DS + 1 NS) = 120 guards, main 0/0, one distinct DC: 120 - 1 - 0 = 119 (the unchanged DC formula)
    expect(loaded.scope.compute({ detachmentId: 'main', self: DCSELF, tiers: TIERS })).toMatchObject({ handled: 119, standard: '3000', total_actual: 900 })
  })
  it('removes permanent-out supervisors and keeps names/guard codes for the tab rows', async () => {
    const loaded = await loadPoolScope(fakeSupabase(tables()), ['main'], ASOF, TODAY)
    expect(loaded.supervisorRows.get('main')?.map((s) => s.employee_id)).toEqual(['dc'])
    expect(loaded.supervisorRows.get('main')?.[0]).toMatchObject({ full_name: 'Name dc', guard_code: 'G-dc', detachment_id: 'main' })
  })
  it('an unlinked detachment loads only itself', async () => {
    const loaded = await loadPoolScope(fakeSupabase(tables()), ['solo'], ASOF, TODAY)
    expect(loaded.memberIds).toEqual(['solo'])
    expect(loaded.scope.headcountScope('solo')).toEqual({ kind: 'own' })
  })
  it('no ids -> an empty scope without touching the database', async () => {
    const loaded = await loadPoolScope({ from: () => { throw new Error('must not query') } }, [], ASOF, TODAY)
    expect(loaded.memberIds).toEqual([])
  })

  // E-U2: effective-range selection with boundaries (closed, ends today, starts today, starts tomorrow)
  it('stored rows: "effective" keeps ranges covering asOf (inclusive both ends); "all" keeps every row (legacy readers, E-R6)', async () => {
    const t = tables()
    t.detachment_supervisor_allowance = [
      alw('r1', 'sub00', 'e1', { client_subsidized: 'A', effective_to: '2026-10-13' }),                     // closed yesterday
      alw('r2', 'sub00', 'e2', { client_subsidized: 'B', effective_to: '2026-10-14' }),                     // ends today
      alw('r3', 'sub00', 'e3', { client_subsidized: 'C', effective_from: '2026-10-14' }),                   // starts today
      alw('r4', 'sub00', 'e4', { client_subsidized: 'D', effective_from: '2026-10-15' }),                   // starts tomorrow
    ]
    const eff = await loadPoolScope(fakeSupabase(t), ['sub00'], ASOF, TODAY)
    expect(['e1', 'e2', 'e3', 'e4'].map((e) => eff.storedByKey.has(allowanceKey('sub00', e)))).toEqual([false, true, true, false])
    const all = await loadPoolScope(fakeSupabase(t), ['sub00'], ASOF, { topologyDate: ASOF, stored: 'all' })
    expect(['e1', 'e2', 'e3', 'e4'].map((e) => all.storedByKey.has(allowanceKey('sub00', e)))).toEqual([true, true, true, true])
  })

  // E-U1: pool membership is judged at topologyDate (today's topology for historical callers)
  it('a sub that ended after the as-of date is a member when topology is judged at the as-of date (explicit historical), but not when judged at today', async () => {
    const t = tables()
    t.detachments = [detRow('main'), detRow('a', { parent_detachment_id: 'main' }), detRow('gone', { parent_detachment_id: 'main', end_date: '2026-09-30' })]
    t.idof_entries = [idof('a', 1, 1), idof('gone', 9, 9)]
    const byAsOf = await loadPoolScope(fakeSupabase(t), ['main'], '2026-09-01', { topologyDate: '2026-09-01' })
    expect(byAsOf.scope.headcountScope('main')).toMatchObject({ pooled: { ds_count: 10, ns_count: 10 } })
    const byToday = await loadPoolScope(fakeSupabase(t), ['main'], '2026-09-01', { topologyDate: ASOF })
    expect(byToday.scope.headcountScope('main')).toMatchObject({ pooled: { ds_count: 1, ns_count: 1 } })
  })

  // E-R2: paged and honest
  it('reads beyond the 1,000-row response cap (every page), never a silently short pool', async () => {
    const t = tables()
    const filler = Array.from({ length: 1200 }, (_, i) => idof('main', 0, 0, `f${String(i).padStart(4, '0')}`))
    // E2 recheck P2#4: KEEP the 60 sub IDOF rows (1 DS + 1 NS each, from tables()) and ADD the 1,200 main fillers + the meaningful line.
    // Id order = f0000..f1199, i-main, i-sub00.., z-real: the first chunk (main + 49 subs) has ~1,251 rows, so 'z-real' (the last id) and
    // the sub rows all sit beyond the 1,000-row cap, INSIDE the queried population (main is in the query).
    t.idof_entries = [...t.idof_entries, ...filler, idof('main', 5, 5, 'z-real')]
    const loaded = await loadPoolScope(fakeSupabase(t, [], { cap: 1000 }), ['main'], ASOF, TODAY)
    expect(loaded.scope.ownHeadcount('main')).toEqual({ ds_count: 5, ns_count: 5 })                              // 0 (i-main) + 5 (z-real)
    expect(loaded.scope.headcountScope('main')).toMatchObject({ pooled: { ds_count: 65, ns_count: 65 } })       // 5 + 60 subs x 1
  })
  // E-R6 recheck ruling: paging order (id) is pagination only; the duplicate-row WINNER is latest effective_from, then updated_at, then
  // greatest id, chosen after ALL pages are loaded. Fixture UUIDs are chosen so id order OPPOSES the rule (the legacy
  // "last returned" row would be the wrong one here).
  const stored = (t: ReturnType<typeof tables>, rows: ReturnType<typeof alw>[], mode: 'all' | 'effective' = 'all') => {
    t.detachment_supervisor_allowance = rows
    return loadPoolScope(fakeSupabase(t), ['sub00'], ASOF, { topologyDate: ASOF, stored: mode })
  }
  const winner = (l: Awaited<ReturnType<typeof loadPoolScope>>) => l.storedByKey.get(allowanceKey('sub00', 'e1'))?.client_subsidized
  it('the fake honours .order(): ascending by id, descending when asked', async () => {
    const f = fakeSupabase({ t: [{ id: 'b' }, { id: 'c' }, { id: 'a' }] })
    const asc = await f.from('t').select('*').order('id', { ascending: true }).range(0, 9)
    expect((asc.data ?? []).map((r) => r.id)).toEqual(['a', 'b', 'c'])
    const desc = await f.from('t').select('*').order('id', { ascending: false }).range(0, 1)
    expect((desc.data ?? []).map((r) => r.id)).toEqual(['c', 'b'])
  })
  it('stored "all": the newer effective_from wins even though the OLDER row has the greater id (id order opposes the rule)', async () => {
    const l = await stored(tables(), [
      alw('aaa-new', 'sub00', 'e1', { client_subsidized: '1500', effective_from: '2026-03-01' }),
      alw('zzz-old', 'sub00', 'e1', { client_subsidized: '1000', effective_from: '2025-01-01', effective_to: '2026-02-28' }),
    ])
    expect(winner(l)).toBe('1500')                       // legacy "last returned by id" would have printed 1000
  })
  it('same effective_from: the later updated_at wins; identical on both: the greatest id wins', async () => {
    const byUpdated = await stored(tables(), [
      alw('aaa', 'sub00', 'e1', { client_subsidized: 'newer', updated_at: '2026-05-02T00:00:00Z' }),
      alw('zzz', 'sub00', 'e1', { client_subsidized: 'older', updated_at: '2026-05-01T00:00:00Z' }),
    ])
    expect(winner(byUpdated)).toBe('newer')
    const byId = await stored(tables(), [
      alw('aaa', 'sub00', 'e1', { client_subsidized: 'lower-id' }),
      alw('mmm', 'sub00', 'e1', { client_subsidized: 'higher-id' }),
    ])
    expect(winner(byId)).toBe('higher-id')
  })
  it('stored "all" adds NO date filtering: a single closed-range row (or one starting in the future) is still the pair\'s row', async () => {
    const l = await stored(tables(), [alw('only', 'sub00', 'e1', { client_subsidized: 'closed', effective_to: '2026-02-28' })])
    expect(winner(l)).toBe('closed')
    expect(winner(await stored(tables(), [alw('fut', 'sub00', 'e1', { client_subsidized: 'future', effective_from: '2026-12-01' })]))).toBe('future')
  })
  it('stored "effective": still exactly the row effective at asOf', async () => {
    const l = await stored(tables(), [
      alw('aaa-new', 'sub00', 'e1', { client_subsidized: '1500', effective_from: '2026-03-01' }),
      alw('zzz-old', 'sub00', 'e1', { client_subsidized: '1000', effective_from: '2025-01-01', effective_to: '2026-02-28' }),
    ], 'effective')
    expect(winner(l)).toBe('1500')
  })
  it('the winner is chosen AFTER all pages load: duplicates on opposite sides of the 1,000-row page boundary', async () => {
    const t = tables()
    const filler = Array.from({ length: 1200 }, (_, i) => alw(`f${String(i).padStart(4, '0')}`, 'sub00', `fe${i}`))
    t.detachment_supervisor_allowance = [
      ...filler,
      alw('a0', 'sub00', 'e1', { client_subsidized: '1500', effective_from: '2026-03-01' }),                         // id-first -> page 1
      alw('z0', 'sub00', 'e1', { client_subsidized: '1000', effective_from: '2025-01-01', effective_to: '2026-02-28' }), // id-last -> page 2
    ]
    const l = await loadPoolScope(fakeSupabase(t, [], { cap: 1000 }), ['sub00'], ASOF, { topologyDate: ASOF, stored: 'all' })
    expect(winner(l)).toBe('1500')
    expect(l.storedByKey.size).toBe(1201)                                                                            // 1,200 fillers + ONE winner for e1
  })
  it.each(['idof_entries', 'detachment_supervisors', 'detachment_supervisor_allowance', 'detachments'])('a failed %s read throws', async (table) => {
    await expect(loadPoolScope(fakeSupabase(tables(), [], { fail: table }), ['main'], ASOF, TODAY)).rejects.toThrow()
  })
})
