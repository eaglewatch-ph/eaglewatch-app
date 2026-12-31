// computeDeviationBlocks (the supervisors-portal deviation page + Home card) must group
// stores under the SAME SA rule as the admin / SA loader: the SQL key
// (store_group_sa_keys, via loadSaBuckets), with a Detachment Commander heading only for a
// store the key leaves unassigned. Modelled on manhour-deviation-loader.totals.test.ts.
import { describe, it, expect, vi } from 'vitest'

// Midday: every shift of the 20th has finished. The cut test moves it.
const clock = vi.hoisted(() => ({ now: Date.parse('2026-09-21T12:00:00+08:00') }))
vi.mock('@/lib/datetime/request-now', async (orig) => ({
  ...(await orig<typeof import('@/lib/datetime/request-now')>()),
  getRequestTodayPHT: () => '2026-09-21',
  getRequestNow: () => clock.now,
}))

import { computeDeviationBlocks } from '@/lib/deviations/compute-blocks'

type Row = Record<string, unknown>
type Result = { data: unknown; error: { message: string } | null }

type World = {
  tables: Record<string, Row[]>
  rpc: Record<string, (args: Record<string, unknown>) => Result>
}

/** A thenable query that filters its table like PostgREST would (eq / in for real). */
function makeQuery(rows: Row[]) {
  let out = rows
  let from = 0
  let to = Infinity
  const q = {
    select: () => q,
    order: () => q,
    lte: () => q,
    gte: () => q,
    or: () => q,
    eq: (col: string, v: unknown) => { out = out.filter((r) => r[col] === v); return q },
    in: (col: string, vs: unknown[]) => { out = out.filter((r) => vs.includes(r[col])); return q },
    range: (a: number, b: number) => { from = a; to = b; return q },
    then: (res: (r: Result) => unknown, rej?: (e: unknown) => unknown) =>
      Promise.resolve({ data: out.slice(from, to === Infinity ? undefined : to + 1), error: null } as Result).then(res, rej),
  }
  return q
}

function fakeSupabase(w: World) {
  return {
    from: (table: string) => makeQuery(w.tables[table] ?? []),
    rpc: async (name: string, args: Record<string, unknown>): Promise<Result> => {
      const fn = w.rpc[name]
      if (!fn) return { data: null, error: { message: `unexpected rpc ${name}` } }
      return fn(args)
    },
  }
}

const PERIOD = { periodStart: '2026-09-14', periodEnd: '2026-09-20' } // Mon..Sun, 7 days

const DOW = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
function idof(det: string, ds: number, ns: number, hpd = 12): Row {
  const r: Row = {
    id: `idof-${det}`, detachment_id: det, post_type: 'permanent', request_type: 'increase',
    start_date: '2020-01-01', end_date: null, hours_per_day: hpd,
  }
  for (const d of DOW) { r[`${d}_ds_count`] = ds; r[`${d}_ns_count`] = ns }
  return r
}

function det(id: string, name: string, over: Row = {}): Row {
  return { id, name, status: 'operational', batch_id: null, sa_name_raw: null, ...over }
}

// e1 is a SUPERVISOR listed as 'Security Assistant' on Alpha; e2 is the real 'sa'-type
// employee on the same store. e1 sorts first, which is what the old own-rule picked.
const EMPLOYEES: Row[] = [
  { id: 'e1', full_name: 'Sam Supervisor' },
  { id: 'e2', full_name: 'Ana Reyes' },
  { id: 'e4', full_name: 'Dan Cruz' },
]

const DETACHMENTS: Row[] = [
  det('d-alpha', 'Alpha'),                                          // two SA junction rows
  det('d-bravo', 'Bravo', { sa_name_raw: ' Dee Lim ' }),            // raw name only
  det('d-bravo2', 'Bravo Two', { sa_name_raw: 'dee lim' }),         // same raw name, other case
  det('d-charlie', 'Charlie'),                                      // nobody
  det('d-echo', 'Echo'),                                            // Detachment Commander only
]

const JUNCTION: Row[] = [
  { id: 'j1', detachment_id: 'd-alpha', employee_id: 'e1', position: 'Security Assistant' },
  { id: 'j2', detachment_id: 'd-alpha', employee_id: 'e2', position: 'Security Assistant' },
  { id: 'j4', detachment_id: 'd-echo', employee_id: 'e4', position: 'Detachment Commander' },
]

// What store_group_sa_keys answers: the sa-type SA beats the supervisor, raw names merge on lower(btrim).
const SA_KEY_ROWS: Row[] = [
  { detachment_id: 'd-alpha', sa_key: 'e2', sa_name_raw: null },
  { detachment_id: 'd-bravo', sa_key: 'raw:dee lim', sa_name_raw: ' Dee Lim ' },
  { detachment_id: 'd-bravo2', sa_key: 'raw:dee lim', sa_name_raw: 'dee lim' },
  { detachment_id: 'd-charlie', sa_key: 'unassigned', sa_name_raw: null },
  { detachment_id: 'd-echo', sa_key: 'unassigned', sa_name_raw: null },
]

function world(over: Partial<World> = {}): World {
  return {
    tables: {
      detachments: DETACHMENTS,
      detachment_supervisors: JUNCTION,
      employees: EMPLOYEES,
      idof_entries: [idof('d-alpha', 2, 1), idof('d-echo', 1, 0)],
      dtr_entries: [],
      payroll_periods: [],
    },
    rpc: {
      manhour_shift_cells: () => ({ data: {}, error: null }),
      store_group_sa_keys: (a) => ({
        data: SA_KEY_ROWS.filter((r) => (a.p_detachment_ids as string[]).includes(r.detachment_id as string)),
        error: null,
      }),
    },
    ...over,
  }
}

const ALL_IDS = DETACHMENTS.map((d) => d.id as string)

async function compute(w: World) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return computeDeviationBlocks(fakeSupabase(w) as any, ALL_IDS, PERIOD)
}

const heading = (blocks: { name: string; saKey?: string; saName?: string }[], name: string) => {
  const b = blocks.find((x) => x.name === name)!
  return { saKey: b.saKey, saName: b.saName }
}

describe('computeDeviationBlocks — SA headings use the one canonical rule', () => {
  it('the sa-type SA beats a lower-id supervisor on the same store (the SQL key decides, not the lowest employee id)', async () => {
    const { blocks, saBucketsError } = await compute(world())
    expect(saBucketsError).toBeNull()
    expect(heading(blocks, 'Alpha')).toEqual({ saKey: 'e2', saName: 'Ana Reyes' })
  })

  it('raw names that differ only by case/whitespace land in ONE group', async () => {
    const { blocks } = await compute(world())
    const a = heading(blocks, 'Bravo')
    const b = heading(blocks, 'Bravo Two')
    expect(a.saKey).toBe('raw:dee lim')
    expect(b).toEqual(a)
  })

  it('a store the key leaves unassigned reads as its Detachment Commander\'s site; one with nobody stays Unassigned', async () => {
    const { blocks } = await compute(world())
    expect(heading(blocks, 'Echo')).toEqual({ saKey: 'dc:e4', saName: 'Dan Cruz' })
    expect(heading(blocks, 'Charlie')).toEqual({ saKey: 'unassigned', saName: 'Unassigned' })
  })

  it('asks the key RPC once, for exactly the requested stores, and leaves the hours alone', async () => {
    const w = world()
    const spy = vi.spyOn(w.rpc, 'store_group_sa_keys')
    const { blocks } = await compute(w)
    expect(spy).toHaveBeenCalledTimes(1)
    expect((spy.mock.calls[0][0].p_detachment_ids as string[]).slice().sort()).toEqual([...ALL_IDS].sort())
    const alpha = blocks.find((b) => b.name === 'Alpha')!
    expect([alpha.dsAuthHrs, alpha.nsAuthHrs]).toEqual([168, 84])   // 2×12×7, 1×12×7
  })

  it('an RPC error surfaces as saBucketsError; every store is still listed, headings Unassigned, no DC heading', async () => {
    const w = world()
    w.rpc.store_group_sa_keys = () => ({ data: null, error: { message: 'rpc down' } })
    const { blocks, saBucketsError } = await compute(w)
    expect(saBucketsError).toBe('rpc down')
    expect(blocks).toHaveLength(5)
    expect(new Set(blocks.map((b) => b.saKey))).toEqual(new Set(['unassigned']))
    const alpha = blocks.find((b) => b.name === 'Alpha')!
    expect([alpha.dsAuthHrs, alpha.nsAuthHrs]).toEqual([168, 84])
  })

  it('marks the authorized store with no duty cell as having no recorded hours, not the one with a cell', async () => {
    const w = world()
    w.rpc.manhour_shift_cells = () => ({ data: { 'd-alpha': [['2026-09-14', 'DS', 0, true]] }, error: null })
    const { blocks } = await compute(w)
    const flag = (name: string) => blocks.find((b) => b.name === name)!.noHoursRecorded
    expect(flag('Echo')).toBe(true)       // authorized, nothing filed
    expect(flag('Alpha')).toBe(false)     // an open duty is a record
    expect(flag('Charlie')).toBe(false)   // nothing authorized: stays in "without authorized manhours"
  })

  it('a failed store read is thrown, never an empty list that reads as no site under its hours', async () => {
    const sb = fakeSupabase(world())
    const realFrom = sb.from
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sb.from = ((table: string): any => {
      const q = realFrom(table)
      if (table !== 'detachments') return q
      q.then = (res: (r: Result) => unknown, rej?: (e: unknown) => unknown) =>
        Promise.resolve({ data: null, error: { message: 'detachments down' } } as Result).then(res, rej)
      return q
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(computeDeviationBlocks(sb as any, ALL_IDS, PERIOD)).rejects.toThrow('detachments')
  })

  // Failure caught: the calendar half-month stands in for the real cut-off, a period with no finished day, and the hours check says nothing.
  it('a failed payroll-period read is thrown, never replaced by calendar half-months', async () => {
    const sb = fakeSupabase(world({ tables: { ...world().tables, detachments: [det('d-alpha', 'Alpha', { batch_id: 'b1' })] } }))
    const realFrom = sb.from
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sb.from = ((table: string): any => {
      const q = realFrom(table)
      if (table !== 'payroll_periods') return q
      Object.assign(q, { limit: () => q })
      q.then = (res: (r: Result) => unknown, rej?: (e: unknown) => unknown) =>
        Promise.resolve({ data: null, error: { message: 'payroll periods down' } } as Result).then(res, rej)
      return q
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(computeDeviationBlocks(sb as any, ['d-alpha'])).rejects.toThrow('payroll periods down')
  })

  it('a failed Detachment Commander read degrades: one console.error, no DC heading, every store kept', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const sb = fakeSupabase(world())
    const realFrom = sb.from
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sb.from = ((table: string): any => {
      const q = realFrom(table)
      if (table !== 'detachment_supervisors') return q
      q.then = (res: (r: Result) => unknown, rej?: (e: unknown) => unknown) =>
        Promise.resolve({ data: null, error: { message: 'dc down' } } as Result).then(res, rej)
      return q
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { blocks, saBucketsError } = await computeDeviationBlocks(sb as any, ALL_IDS, PERIOD)
    expect(saBucketsError).toBeNull()
    expect(blocks).toHaveLength(5)
    expect(heading(blocks, 'Echo')).toEqual({ saKey: 'unassigned', saName: 'Unassigned' })
    expect(heading(blocks, 'Alpha').saKey).toBe('e2')
    expect(err).toHaveBeenCalledTimes(1)
    err.mockRestore()
  })
})

describe('computeDeviationBlocks — only finished days', () => {
  it('last night is left out until the store window end + 2 h, then counted', async () => {
    const w = world()
    w.tables.detachments = DETACHMENTS.map((d) => (d.id === 'd-alpha' ? { ...d, duty_ns_start: '18:00:00', duty_ns_end: '06:00:00' } : d))
    w.rpc.manhour_shift_cells = () => ({ data: { 'd-alpha': [['2026-09-20', 'NS', 12, false]] }, error: null })
    const at = async (time: string) => {
      clock.now = Date.parse(`2026-09-21T${time}:00+08:00`)
      const r = await compute(w)
      const alpha = r.blocks.find((b) => b.name === 'Alpha')!
      return { auth: alpha.nsAuthHrs, actual: alpha.nsActualHrs, open: [r.blocks.filter((b) => b.dsPending).length, r.blocks.filter((b) => b.nsPending).length] }
    }
    const before = await at('07:59')
    const after = await at('08:00')
    clock.now = Date.parse('2026-09-21T12:00:00+08:00')
    expect(before).toEqual({ auth: 72, actual: 0, open: [0, 1] })
    expect(after).toEqual({ auth: 84, actual: 12, open: [0, 0] })
  })

  it('a just-closed store whose only shift is still running is counted as waiting', async () => {
    const w = world()
    w.tables.detachments = [det('d-fox', 'Foxtrot', { status: 'terminated', end_date: '2026-09-20', duty_ns_start: '18:00:00', duty_ns_end: '06:00:00' })]
    w.tables.idof_entries = [idof('d-fox', 0, 1)]
    clock.now = Date.parse('2026-09-21T07:00:00+08:00')
    const r = await computeDeviationBlocks(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fakeSupabase(w) as any, ['d-fox'], { periodStart: '2026-09-20', periodEnd: '2026-09-20' },
    )
    clock.now = Date.parse('2026-09-21T12:00:00+08:00')
    expect({ listed: r.blocks.map((b) => b.name), open: [r.blocks.filter((b) => b.dsPending).length, r.blocks.filter((b) => b.nsPending).length] }).toEqual({ listed: ['Foxtrot'], open: [0, 1] })
  })

  it('a period with future days counts authorization through yesterday only', async () => {
    const r = await computeDeviationBlocks(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fakeSupabase(world()) as any, ALL_IDS, { periodStart: '2026-09-14', periodEnd: '2026-09-30' },
    )
    const alpha = r.blocks.find((b) => b.name === 'Alpha')!
    expect([alpha.dsAuthHrs, alpha.nsAuthHrs]).toEqual([168, 84])   // 7 finished days, not 17
    expect([r.periodEnd, r.countedThrough]).toEqual(['2026-09-30', '2026-09-20'])
  })
})
