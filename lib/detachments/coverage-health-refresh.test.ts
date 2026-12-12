import { describe, it, expect } from 'vitest'
import { assembleCoverageRows, refreshCoverageHealthSnapshot } from './coverage-health-refresh'
import type { Pool } from './pools'

const emptyInput = {
  pools: new Map<string, Pool>(),
  poolOf: new Map<string, string>(),
  activeIds: [] as string[],
  ownAuthorized: new Map<string, number>(),
  ownOnDuty: new Map<string, number>(),
  poolAuthorized: new Map<string, number>(),
  poolOnDuty: new Map<string, number>(),
}

function unlinkedPool(id: string): Pool {
  return { mainId: id, mainName: id.toUpperCase(), memberIds: [id], subIds: [], relieverRatio: null }
}

describe('assembleCoverageRows', () => {
  it('produces one row per active detachment with computed health (unlinked detachments)', () => {
    const ids = ['a', 'b', 'c', 'd']
    const rows = assembleCoverageRows({
      ...emptyInput,
      pools: new Map(ids.map((id) => [id, unlinkedPool(id)])),
      poolOf: new Map(ids.map((id) => [id, id])),
      activeIds: ids,
      poolAuthorized: new Map([['a', 4], ['b', 4], ['c', 0]]),   // d absent → ?? 0
      poolOnDuty: new Map([['a', 4], ['b', 1]]),                  // c, d absent → ?? 0
    }, 'T')
    const byId = Object.fromEntries(rows.map((r) => [r.detachment_id, r]))
    expect(byId['a']).toMatchObject({ authorized: 4, on_duty: 4, health: 'green', pooled_into_detachment_id: null })
    expect(byId['b']).toMatchObject({ authorized: 4, on_duty: 1, health: 'red' }) // 0.25
    expect(byId['c']).toMatchObject({ authorized: 0, on_duty: 0, health: 'grey' })
    expect(byId['d']).toMatchObject({ authorized: 0, on_duty: 0, health: 'grey' })
  })

  it('stamps every row with the same computed_at', () => {
    const rows = assembleCoverageRows({
      ...emptyInput,
      pools: new Map([['a', unlinkedPool('a')]]), poolOf: new Map([['a', 'a']]), activeIds: ['a'],
      poolAuthorized: new Map([['a', 2]]), poolOnDuty: new Map([['a', 1]]),
    }, '2026-06-08T01:00:00.000Z')
    expect(rows[0].computed_at).toBe('2026-06-08T01:00:00.000Z')
    expect(rows[0].health).toBe('amber') // 0.5
  })

  it('a main row carries the pooled verdict; a sub row is pooled with its main and has its own numbers', () => {
    const pools = new Map<string, Pool>([['m', { mainId: 'm', mainName: 'M', memberIds: ['m', 's'], subIds: ['s'], relieverRatio: '4:1' }]])
    const rows = assembleCoverageRows({
      pools, poolOf: new Map([['m', 'm'], ['s', 'm']]), activeIds: ['m', 's'],
      ownAuthorized: new Map([['m', 5], ['s', 3]]), ownOnDuty: new Map([['m', 2], ['s', 0]]),
      poolAuthorized: new Map([['m', 8]]), poolOnDuty: new Map([['m', 8]]),
    }, 'T')
    expect(rows).toEqual([
      { detachment_id: 'm', authorized: 8, on_duty: 8, health: 'green', pooled_into_detachment_id: null, computed_at: 'T' },
      { detachment_id: 's', authorized: 3, on_duty: 0, health: 'pooled', pooled_into_detachment_id: 'm', computed_at: 'T' },
    ])
  })

  it('an unlinked detachment writes pooled_into_detachment_id = null (which also clears it after an unlink)', () => {
    const rows = assembleCoverageRows({
      pools: new Map([['u', unlinkedPool('u')]]),
      poolOf: new Map([['u', 'u']]), activeIds: ['u'],
      ownAuthorized: new Map([['u', 4]]), ownOnDuty: new Map([['u', 1]]),
      poolAuthorized: new Map([['u', 4]]), poolOnDuty: new Map([['u', 1]]),
    }, 'T')
    expect(rows[0]).toMatchObject({ health: 'red', pooled_into_detachment_id: null })
  })

  it('an active detachment outside any pool (past end_date but not yet terminated) falls back to its own numbers, never pooled', () => {
    const rows = assembleCoverageRows({
      ...emptyInput, activeIds: ['x'],
      ownAuthorized: new Map([['x', 4]]), ownOnDuty: new Map([['x', 4]]),
    }, 'T')
    expect(rows[0]).toEqual({ detachment_id: 'x', authorized: 4, on_duty: 4, health: 'green', pooled_into_detachment_id: null, computed_at: 'T' })
  })
})

// ── refreshCoverageHealthSnapshot wiring (fake admin client) ──────────────────

type Rec = Record<string, unknown>
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const
function idofLine(detId: string, ds: number, ns: number, req: 'increase' | 'decrease' = 'increase'): Rec {
  const row: Rec = { detachment_id: detId, post_type: 'permanent', request_type: req, start_date: '2020-01-01', end_date: null }
  for (const d of DAYS) { row[`${d}_ds_count`] = ds; row[`${d}_ns_count`] = ns }
  return row
}
function fakeAdmin(tables: Record<string, Rec[]>, singles: Record<string, Rec | null> = {}) {
  const upserts: Rec[][] = []
  const deletes: string[][] = []
  const admin = {
    from: (table: string) => {
      const b: Record<string, unknown> = {}
      for (const m of ['select', 'in', 'lte', 'not', 'eq', 'order']) b[m] = () => b
      // The date-filtered IDOF read (.or on end_date) drops ended rows like PostgREST; the date-free coverage read has no .or.
      let dated = false
      b.or = () => { dated = true; return b }
      b.range = async (from: number, to: number) => {
        const rows = (tables[table] ?? []).filter((r) => !(dated && table === 'idof_entries' && r.end_date && (r.end_date as string) < '2026-01-01'))
        return { data: rows.slice(from, to + 1), error: null }
      }
      b.maybeSingle = async () => ({ data: singles[table] ?? null, error: null })
      b.upsert = async (rows: Rec[]) => { upserts.push(rows); return { error: null } }
      b.delete = () => ({ in: async (_c: string, ids: string[]) => { deletes.push(ids); return { error: null } } })
      return b
    },
  }
  return { admin, upserts, deletes }
}
const det = (id: string, parent: string | null = null, ratio: string | null = null, saved: Rec = {}): Rec =>
  ({ id, name: id.toUpperCase(), parent_detachment_id: parent, status: 'operational', end_date: null, reliever_ratio: ratio, ds_count: null, ns_count: null, start_date: null, ...saved })
const guard = (id: string, detId: string, status = 'on_duty'): Rec => ({ id, detachment_id: detId, status, employee_type: 'guard' })

describe('refreshCoverageHealthSnapshot', () => {
  it('writes the pooled verdict on the main and a pooled row with its own numbers on the sub', async () => {
    // Main m: 2 posts DS + 2 NS = 4 (own on duty 4). Sub s: 1 DS + 1 NS = 2 (own on duty 0). Pool 6 posts, 4 on duty → amber.
    const { admin, upserts } = fakeAdmin({
      detachments: [det('m', null, '6:1'), det('s', 'm')],
      idof_entries: [idofLine('m', 2, 2), idofLine('s', 1, 1)],
      employees: [guard('g1', 'm'), guard('g2', 'm'), guard('g3', 'm'), guard('g4', 'm')],
      v_overdue_movements: [],
      detachment_coverage_health: [],
    })
    const res = await refreshCoverageHealthSnapshot(admin)
    const rows = Object.fromEntries(upserts.flat().map((r) => [r.detachment_id as string, r]))
    expect(rows['m']).toMatchObject({ authorized: 6, on_duty: 4, health: 'amber', pooled_into_detachment_id: null })
    expect(rows['s']).toMatchObject({ authorized: 2, on_duty: 0, health: 'pooled', pooled_into_detachment_id: 'm' })
    expect(res.counts).toEqual({ green: 0, amber: 1, red: 0, grey: 0, pooled: 1 })
  })

  it('an unlinked detachment is judged alone and clears any stale pooled_into_detachment_id', async () => {
    const { admin, upserts } = fakeAdmin({
      detachments: [det('u')],
      idof_entries: [idofLine('u', 1, 1)],
      employees: [guard('g1', 'u'), guard('g2', 'u')],
      v_overdue_movements: [],
      detachment_coverage_health: [],
    })
    await refreshCoverageHealthSnapshot(admin)
    expect(upserts.flat()).toEqual([expect.objectContaining({ detachment_id: 'u', health: 'green', authorized: 2, on_duty: 2, pooled_into_detachment_id: null })])
  })

  // Catches (#2336): a saved-count store (no IDOF) getting authorized 0 and a grey pin while the drawer shows its saved count.
  it("a saved-count store's authorized is its saved total, not 0 (no longer grey)", async () => {
    const { admin, upserts } = fakeAdmin({
      detachments: [det('u', null, null, { ds_count: 2, ns_count: 1 })],
      idof_entries: [], employees: [guard('g1', 'u')], v_overdue_movements: [], detachment_coverage_health: [],
    })
    await refreshCoverageHealthSnapshot(admin)
    expect(upserts.flat()[0]).toMatchObject({ detachment_id: 'u', authorized: 3, on_duty: 1, health: 'red' })
  })

  // Catches: the date-filtered IDOF read dropping an ENDED permanent row, so a covered store reads as uncovered and its
  // stale saved ds=3 is published. The date-free coverage read must keep it at 0.
  it('a store whose only permanent IDOF ENDED stays at 0, not its saved ds=3 (loader level)', async () => {
    const { admin, upserts } = fakeAdmin({
      detachments: [det('u', null, null, { ds_count: 3, ns_count: 0 })],
      idof_entries: [{ ...idofLine('u', 1, 0), end_date: '2020-02-01' }], employees: [], v_overdue_movements: [], detachment_coverage_health: [],
    })
    await refreshCoverageHealthSnapshot(admin)
    expect(upserts.flat()[0]).toMatchObject({ detachment_id: 'u', authorized: 0, health: 'grey' })
  })

  it('an overdue guard (v_overdue_movements) does not count as on duty at the pool', async () => {
    const { admin, upserts } = fakeAdmin({
      detachments: [det('u')],
      idof_entries: [idofLine('u', 1, 1)],
      employees: [guard('g1', 'u'), guard('g2', 'u')],
      v_overdue_movements: [{ id: 'mv1', guard_id: 'g2' }],
      detachment_coverage_health: [],
    })
    await refreshCoverageHealthSnapshot(admin)
    expect(upserts.flat()[0]).toMatchObject({ authorized: 2, on_duty: 1, health: 'amber' })
  })
})
