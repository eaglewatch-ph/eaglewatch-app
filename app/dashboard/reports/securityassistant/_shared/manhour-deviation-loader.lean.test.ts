// `lean: true` (used only by the manhours-off-budget anomaly rule) must produce the SAME authorized / temporary /
// actual hours per block as the full load, with one narrow idof_entries read and no SA / drift work.
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/datetime/request-now', async (orig) => ({
  ...(await orig<typeof import('@/lib/datetime/request-now')>()),
  getRequestTodayPHT: () => '2026-09-21',
}))

import { loadManhourDeviationData } from './manhour-deviation-loader'

type Row = Record<string, unknown>
type Result = { data: unknown; error: { message: string } | null; status?: number }

const calls: { table: string; select: string | null; ors: string[]; hasIn: boolean }[] = []
let rpcCalls: string[] = []

function makeQuery(table: string, rows: Row[]) {
  let out = rows
  let from = 0
  let to = Infinity
  const rec = { table, select: null as string | null, ors: [] as string[], hasIn: false }
  calls.push(rec)
  const q = {
    select: (c?: string) => { rec.select = c ?? null; return q },
    order: () => q,
    eq: (col: string, v: unknown) => { out = out.filter((r) => r[col] === v); return q },
    in: (col: string, vs: unknown[]) => { if (col === 'detachment_id') rec.hasIn = true; out = out.filter((r) => vs.includes(r[col])); return q },
    // The two forms the lean read uses: `<col>.is.null,<col>.lte.<v>` / `<col>.is.null,<col>.gte.<v>`.
    or: (expr: string) => {
      rec.ors.push(expr)
      const [nullPart, cmpPart] = expr.split(',')
      const col = nullPart.split('.')[0]
      const [, op, val] = cmpPart.split('.')
      out = out.filter((r) => r[col] == null || (op === 'lte' ? (r[col] as string) <= val : (r[col] as string) >= val))
      return q
    },
    gte: (col: string, v: string) => { out = out.filter((r) => (r[col] as string) >= v); return q },
    lte: (col: string, v: string) => { out = out.filter((r) => (r[col] as string) <= v); return q },
    range: (a: number, b: number) => { from = a; to = b; return q },
    single: async (): Promise<Result> => ({ data: out[0] ?? null, error: null }),
    then: (res: (r: Result) => unknown, rej?: (e: unknown) => unknown) =>
      Promise.resolve({ data: out.slice(from, to === Infinity ? undefined : to + 1), error: null } as Result).then(res, rej),
  }
  return q
}

const DOW = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
function idof(id: string, det: string, over: Row = {}): Row {
  const r: Row = {
    id, detachment_id: det, post_type: 'permanent', request_type: 'increase',
    start_date: '2020-01-01', end_date: null, hours_per_day: 12, ...over,
  }
  for (const d of DOW) { r[`${d}_ds_count`] = (over.ds as number) ?? 2; r[`${d}_ns_count`] = (over.ns as number) ?? 1 }
  delete r.ds; delete r.ns
  return r
}
const det = (id: string, name: string): Row => ({
  id, name, status: 'operational', batch_id: null, client_id: 'c',
  duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null, shift_cutoff_time: null,
})

const TABLES: Record<string, Row[]> = {
  detachments: [det('d1', 'Alpha'), det('d2', 'Bravo'), det('d3', 'Charlie')],
  idof_entries: [
    idof('i1', 'd1'),
    idof('i2', 'd1', { request_type: 'decrease', ds: 1, ns: 0, start_date: '2026-09-16' }),
    idof('i3', 'd1', { post_type: 'temporary', ds: 1, ns: 1, start_date: '2026-09-15', end_date: '2026-09-18' }),
    idof('i4', 'd2', { hours_per_day: 8, ds: 3 }),
    idof('i5', 'd2', { end_date: '2026-01-31' }),                 // ended long before the period
    idof('i6', 'd3', { start_date: '2027-01-01' }),               // starts after the period
    idof('i7', 'd3', { post_type: 'temporary', request_type: 'decrease', ds: 1, ns: 1 }),
  ],
}
const DTR: Row[] = [
  { detachment_id: 'd1', ds_actual_hrs: 100, ns_actual_hrs: 40 },
  { detachment_id: 'd2', ds_actual_hrs: 150.5, ns_actual_hrs: 0 },
]
// The same duty as dtr_entries rows, which manhour_shift_cells groups.
TABLES.dtr_entries = DTR.flatMap((r) => (['DS', 'NS'] as const).map((shift) => ({
  id: `${r.detachment_id}-${shift}`, detachment_id: r.detachment_id, work_date: '2026-09-14', shift,
  hours_rendered: shift === 'DS' ? r.ds_actual_hrs : r.ns_actual_hrs,
})))

/** manhour_shift_cells over the fixture's duty rows (the SQL itself is covered by supabase/tests). */
function shiftCells(rows: Row[], a: Record<string, unknown>) {
  const out: Record<string, [string, string, number, boolean][]> = {}
  for (const r of rows) {
    const date = r.work_date as string
    if (!(a.p_detachment_ids as string[]).includes(r.detachment_id as string)) continue
    if (date < (a.p_period_start as string) || date > (a.p_period_end as string)) continue
    ;(out[r.detachment_id as string] ??= []).push([date, r.shift as string, r.hours_rendered as number, false])
  }
  return out
}

function fakeSupabase() {
  return {
    from: (table: string) => makeQuery(table, TABLES[table] ?? []),
    rpc: async (name: string, args: Record<string, unknown>): Promise<Result> => {
      rpcCalls.push(name)
      if (name === 'manhour_shift_cells') return { data: shiftCells(TABLES.dtr_entries, args), error: null }
      if (name === 'store_group_sa_keys') return { data: [], error: null }
      return { data: null, error: { message: `unexpected rpc ${name}` } }
    },
  }
}

const base = {
  userId: 'u', isAdmin: true, isSA: false, clientName: null,
  periodStart: '2026-09-14', periodEnd: '2026-09-20',
}
const hours = (r: Awaited<ReturnType<typeof loadManhourDeviationData>>) =>
  r.blocks.map((b) => ({
    id: b.id, name: b.name, dsAuthHrs: b.dsAuthHrs, nsAuthHrs: b.nsAuthHrs, dsTempHrs: b.dsTempHrs, nsTempHrs: b.nsTempHrs,
    dsActualHrs: b.dsActualHrs, nsActualHrs: b.nsActualHrs,
  }))

describe('loadManhourDeviationData lean', () => {
  it('returns the same hours as the full load', async () => {
    const full = await loadManhourDeviationData({ ...base, supabase: fakeSupabase() as never })
    const lean = await loadManhourDeviationData({ ...base, supabase: fakeSupabase() as never, lean: true })
    expect(hours(lean)).toEqual(hours(full))
    expect(hours(full).find((b) => b.id === 'd1')?.dsTempHrs).not.toBe(0) // the fixture does exercise temporary hours
    expect(lean.periods).toEqual(full.periods)
    expect(lean.allDetachments).toEqual(full.allDetachments)
  })

  it('reads idof_entries once with narrow columns, unfiltered by detachment when all are visible, and skips SA work', async () => {
    calls.length = 0
    rpcCalls = []
    await loadManhourDeviationData({ ...base, supabase: fakeSupabase() as never, lean: true })
    const idofReads = calls.filter((c) => c.table === 'idof_entries')
    expect(idofReads).toHaveLength(1)
    expect(idofReads[0].select).not.toBe('*')
    expect(idofReads[0].hasIn).toBe(false)
    expect(idofReads[0].ors).toHaveLength(2)
    expect(rpcCalls).toEqual(['manhour_shift_cells'])
    expect(calls.some((c) => c.table === 'detachment_supervisors')).toBe(false)
  })

  it('throws on a failed duty-hours RPC instead of reading it as zero hours', async () => {
    const supabase = { ...fakeSupabase(), rpc: async (): Promise<Result> => ({ data: null, error: { message: 'down' } }) }
    await expect(loadManhourDeviationData({ ...base, supabase: supabase as never, lean: true })).rejects.toThrow('manhour_shift_cells')
  })

  it('throws on a duty-hours RPC that never reached the server (status 0, no error)', async () => {
    const supabase = { ...fakeSupabase(), rpc: async (): Promise<Result> => ({ data: null, error: null, status: 0 }) }
    await expect(loadManhourDeviationData({ ...base, supabase: supabase as never, lean: true })).rejects.toThrow('manhour_shift_cells')
  })

  it('chunks the idof read by detachment when only some detachments are visible', async () => {
    calls.length = 0
    await loadManhourDeviationData({ ...base, supabase: fakeSupabase() as never, lean: true, detFilter: 'd1' })
    const idofReads = calls.filter((c) => c.table === 'idof_entries')
    expect(idofReads.length).toBeGreaterThan(0)
    expect(idofReads.every((c) => c.hasIn)).toBe(true)
  })
})
