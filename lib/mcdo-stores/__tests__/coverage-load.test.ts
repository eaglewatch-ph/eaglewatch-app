import { describe, it, expect } from 'vitest'
import { loadGuardCoverage } from '../coverage-load'

type Row = Record<string, unknown>
type Call = { table: string; method: string; args: unknown[] }

// Tiny in-memory PostgREST stand-in: honours in / eq / is / gte / lte / order / limit / range, records calls, and answers the
// mcdo_last_soundoffs RPC (latest live sound-off per id at or after p_since) from the guard_soundoffs rows.
function mockSupabase(tables: Record<string, Row[]>, opts: { failTable?: string; failRpc?: boolean } = {}) {
  const calls: Call[] = []
  return {
    calls,
    rpc(name: string, args: { p_detachment_ids: string[]; p_since: string }) {
      calls.push({ table: `rpc:${name}`, method: 'rpc', args: [args] })
      if (opts.failRpc) return Promise.resolve({ data: null, error: { message: 'boom' } })
      const out: { detachment_id: string; last_submitted_at: string }[] = []
      for (const id of new Set(args.p_detachment_ids)) {
        const last = (tables.guard_soundoffs ?? [])
          .filter((r) => r.detachment_id === id && (r.deleted_at ?? null) === null && String(r.submitted_at) >= args.p_since)
          .map((r) => String(r.submitted_at)).sort().pop()
        if (last) out.push({ detachment_id: id, last_submitted_at: last })
      }
      return Promise.resolve({ data: out, error: null })
    },
    from(table: string) {
      const filters: ((r: Row) => boolean)[] = []
      let order: { col: string; asc: boolean } | null = null
      let lim: number | null = null
      const rec = (method: string, fn?: (...a: any[]) => void) => (...args: unknown[]) => { calls.push({ table, method, args }); fn?.(...args); return q }
      const run = (from?: number, to?: number) => {
        if (opts.failTable === table) return Promise.resolve({ data: null, error: { message: 'boom' } })
        let rows = (tables[table] ?? []).filter((r) => filters.every((f) => f(r)))
        if (order) { const { col, asc } = order; rows = [...rows].sort((a, b) => (String(a[col]) < String(b[col]) ? -1 : 1) * (asc ? 1 : -1)) }
        if (lim != null) rows = rows.slice(0, lim)
        if (from != null && to != null) rows = rows.slice(from, to + 1)
        return Promise.resolve({ data: rows, error: null, status: 200 })
      }
      const q: any = {
        select: rec('select'),
        in: rec('in', (col: string, vals: unknown[]) => filters.push((r) => vals.includes(r[col]))),
        eq: rec('eq', (col: string, v: unknown) => filters.push((r) => r[col] === v)),
        is: rec('is', (col: string, v: unknown) => filters.push((r) => (r[col] ?? null) === v)),
        gte: rec('gte', (col: string, v: string) => filters.push((r) => String(r[col]) >= v)),
        lte: rec('lte', (col: string, v: string) => filters.push((r) => String(r[col]) <= v)),
        order: rec('order', (col: string, o?: { ascending?: boolean }) => { if (!order) order = { col, asc: o?.ascending !== false } }),
        limit: rec('limit', (n: number) => { lim = n }),
        range: (from: number, to: number) => run(from, to),
        then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => run().then(res, rej),
      }
      return q
    },
  }
}

const TODAY = '2026-11-13' // PHT day of NOW
const NOW = '2026-11-13T04:00:00Z' // 12:00 PHT; "on shift now" looks back 24 h to 2026-11-12T04:00Z
const so = (id: string, guard_id: string, detachment_id: string, type: string, submitted_at: string) =>
  ({ id, guard_id, detachment_id, type, submitted_at, deleted_at: null })

describe('loadGuardCoverage', () => {
  const dets = [
    { id: 'a', status: 'operational' },
    { id: 'b', status: 'operational' },
    { id: 'c', status: 'terminated' },
    { id: 'd', status: 'terminated' },
  ]
  const tables = () => ({
    employees: [
      { id: 'e1', full_name: 'Ana Reyes', detachment_id: 'a', status: 'on_duty', employee_type: 'guard' },
      { id: 'e2', full_name: 'Ben Cruz', detachment_id: 'a', status: 'borrowed', employee_type: 'supervisor' },
      { id: 'e3', full_name: 'Out Guy', detachment_id: 'a', status: 'resigned', employee_type: 'guard' },
      { id: 'e4', full_name: 'Cy Tan', detachment_id: 'c', status: 'on_duty', employee_type: 'guard' },
      { id: 'e10', full_name: 'Desk Clerk', detachment_id: 'a', status: 'on_duty', employee_type: 'office' },
    ],
    guard_soundoffs: [
      so('s1', 'e1', 'a', 'start', '2026-11-13T00:30:00Z'),
      // overnight carry-over: started 18 h ago, still on shift
      so('s6', 'e5', 'a', 'start', '2026-11-12T10:00:00Z'),
      // started at a, then ended at a detachment that is not in the list: the shift is over
      so('s7', 'e6', 'a', 'start', '2026-11-13T00:00:00Z'),
      so('s8', 'e6', 'zz', 'end', '2026-11-13T02:00:00Z'),
      // started more than 24 h ago: not on shift now
      so('s9', 'e11', 'd', 'start', '2026-11-12T03:00:00Z'),
      // yesterday (PHT) at b, ended: shows up as "last sound-off", nobody is on shift
      so('s2', 'e9', 'b', 'start', '2026-11-11T23:00:00Z'),
      so('s3', 'e9', 'b', 'end', '2026-11-12T08:00:00Z'),
      // far outside the 60-day window
      so('s4', 'e8', 'c', 'start', '2026-01-02T00:00:00Z'),
      { ...so('s5', 'e7', 'b', 'start', '2026-11-12T20:00:00Z'), deleted_at: '2026-11-12T21:00:00Z' },
    ],
  })

  it('joins posted (guards + supervisors on duty / borrowed), on shift now (24 h, last start/end wins), and the last sound-off where nobody is on shift', async () => {
    const m = await loadGuardCoverage(mockSupabase(tables()), dets, TODAY, NOW)
    // e1 (today) + e5 (overnight) are on shift; e6 ended elsewhere
    expect(m.get('a')).toEqual({ posted: 2, postedNames: ['Ana Reyes', 'Ben Cruz'], onShift: 2, lastSoundoffDate: null })
    // latest live sound-off at b: 2026-11-12T08:00Z = 2026-11-12 PHT; the deleted one is ignored
    expect(m.get('b')).toMatchObject({ posted: 0, onShift: 0, lastSoundoffDate: '2026-11-12' })
    // terminated with guards posted: looked up, nothing inside the window
    expect(m.get('c')).toMatchObject({ posted: 1, onShift: 0, lastSoundoffDate: null })
    // a start older than 24 h is not on shift (outside the read window, found by the lookback only for active/posted ones)
    expect(m.get('d')).toMatchObject({ posted: 0, onShift: 0 })
  })

  it('skips the lookback for a terminated detachment with nobody posted', async () => {
    const sb = mockSupabase(tables())
    await loadGuardCoverage(sb, dets, TODAY, NOW)
    const lookups = sb.calls.filter((c) => c.method === 'rpc')
    expect(lookups).toHaveLength(1)
    const args = lookups[0].args[0] as { p_detachment_ids: string[]; p_since: string }
    expect([...args.p_detachment_ids].sort()).toEqual(['b', 'c'])
  })

  it('does the whole lookback in ONE grouped call (no per-detachment guard_soundoffs read) with the 60-day window start', async () => {
    const sb = mockSupabase(tables())
    await loadGuardCoverage(sb, dets, TODAY, NOW)
    expect(sb.calls.filter((c) => c.method === 'rpc')).toHaveLength(1)
    expect(sb.calls.filter((c) => c.table === 'guard_soundoffs' && c.method === 'eq')).toHaveLength(0)
    expect(sb.calls.filter((c) => c.table === 'guard_soundoffs' && c.method === 'limit')).toHaveLength(0)
    const args = sb.calls.find((c) => c.method === 'rpc')!.args[0] as { p_since: string }
    expect(args.p_since).toBe('2026-09-14T16:00:00.000Z') // 2026-09-15 00:00 PHT: today minus 59 days
  })

  it('chunks a large lookback: 1,200 detachments make 3 RPC calls of at most 500 ids', async () => {
    const many = Array.from({ length: 1200 }, (_, i) => ({ id: `x${i}`, status: 'operational' }))
    const sb = mockSupabase({ employees: [], guard_soundoffs: [] })
    await loadGuardCoverage(sb, many, TODAY, NOW)
    const rpcs = sb.calls.filter((c) => c.method === 'rpc').map((c) => (c.args[0] as { p_detachment_ids: string[] }).p_detachment_ids.length)
    expect(rpcs.sort((a, b) => a - b)).toEqual([200, 500, 500])
  })

  it('rejects when the lookback RPC fails: a quietly short result would show guarded stores as never sounded off', async () => {
    await expect(loadGuardCoverage(mockSupabase(tables(), { failRpc: true }), dets, TODAY, NOW)).rejects.toThrow('last sound-off lookup failed')
  })

  it('chunks the id lists: 130 detachments never go through a single .in()', async () => {
    const many = Array.from({ length: 130 }, (_, i) => ({ id: `x${i}`, status: 'terminated' }))
    const sb = mockSupabase({ employees: [], guard_soundoffs: [] })
    await loadGuardCoverage(sb, many, TODAY, NOW)
    const ins = sb.calls.filter((c) => c.method === 'in' && c.args[0] === 'detachment_id')
    expect(ins.length).toBeGreaterThan(2)
    expect(Math.max(...ins.map((c) => (c.args[1] as string[]).length))).toBeLessThan(100)
  })

  it('rejects on a read error rather than reporting every store unguarded', async () => {
    await expect(loadGuardCoverage(mockSupabase(tables(), { failTable: 'employees' }), dets, TODAY, NOW)).rejects.toBeTruthy()
  })

  it('returns an empty map for no detachments without querying', async () => {
    const sb = mockSupabase({})
    expect((await loadGuardCoverage(sb, [], TODAY, NOW)).size).toBe(0)
    expect(sb.calls).toHaveLength(0)
  })
})
