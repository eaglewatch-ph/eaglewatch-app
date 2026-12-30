// Characterization of loadManhourDeviationData's NUMBERS, driven by a chainable
// supabase fake. Written BEFORE the SA-heading change (store-group extra E6,
// decision D6) and kept unchanged after it: the totals tests below must stay green
// through that change, because only the SA headings may move, never an hour.
//
// The fake answers exactly the reads the loader makes and applies .eq/.in filters
// for real, so a dropped filter or a lost store changes the totals and goes red.
import { describe, it, expect, vi } from 'vitest'

const TODAY = '2026-09-21'
// Midday: every shift of the 20th has finished. The cut test moves it.
const clock = vi.hoisted(() => ({ now: Date.parse('2026-09-21T12:00:00+08:00') }))
vi.mock('@/lib/datetime/request-now', async (orig) => ({
  ...(await orig<typeof import('@/lib/datetime/request-now')>()),
  getRequestTodayPHT: () => TODAY,
  getRequestNow: () => clock.now,
}))

import { loadManhourDeviationData } from './manhour-deviation-loader'

type Row = Record<string, unknown>
type Result = { data: unknown; error: { message: string } | null }

type World = {
  tables: Record<string, Row[]>
  rpc: Record<string, (args: Record<string, unknown>) => Result>
}

/** A thenable query that filters its table like PostgREST would. */
function makeQuery(rows: Row[]) {
  let out = rows
  let from = 0
  let to = Infinity
  const q = {
    select: () => q,
    // Only a descending order (the payroll_periods read) sorts; the others keep the fixture order.
    order: (col: string, o?: { ascending?: boolean }) => {
      if (o?.ascending === false) out = [...out].sort((a, b) => (b[col] as string).localeCompare(a[col] as string))
      return q
    },
    limit: (n: number) => { to = from + n - 1; return q },
    eq: (col: string, v: unknown) => { out = out.filter((r) => r[col] === v); return q },
    in: (col: string, vs: unknown[]) => { out = out.filter((r) => vs.includes(r[col])); return q },
    gte: (col: string, v: string) => { out = out.filter((r) => (r[col] as string) >= v); return q },
    lte: (col: string, v: string) => { out = out.filter((r) => (r[col] as string) <= v); return q },
    range: (a: number, b: number) => { from = a; to = b; return q },
    single: async (): Promise<Result> => ({ data: out[0] ?? null, error: null }),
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

// ── The world ───────────────────────────────────────────────────────────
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
  return {
    id, name, status: 'operational', batch_id: null, sa_name_raw: null, client_id: 'c-ps',
    duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null, shift_cutoff_time: null,
    ...over,
  }
}

// e1 is a SUPERVISOR listed as 'Security Assistant' on Alpha; e2 is the real 'sa'-type
// employee on the same store. e1 sorts first, which is what the old rule picked.
const EMPLOYEES: Row[] = [
  { id: 'e1', full_name: 'Sam Supervisor' },
  { id: 'e2', full_name: 'Ana Reyes' },
  { id: 'e3', full_name: 'Cora Diaz' },
  { id: 'e4', full_name: 'Dan Cruz' },
]

const DETACHMENTS: Row[] = [
  det('d-alpha', 'Alpha'),                                          // two SA junction rows
  det('d-bravo', 'Bravo', { sa_name_raw: ' Dee Lim ' }),            // raw name only
  det('d-charlie', 'Charlie'),                                      // nobody
  det('d-delta', 'Delta', { client_id: null }),                     // clientless, has an SA
  det('d-echo', 'Echo'),                                            // Detachment Commander only
]

const JUNCTION: Row[] = [
  { id: 'j1', detachment_id: 'd-alpha', employee_id: 'e1', position: 'Security Assistant' },
  { id: 'j2', detachment_id: 'd-alpha', employee_id: 'e2', position: 'Security Assistant' },
  { id: 'j3', detachment_id: 'd-delta', employee_id: 'e3', position: 'Security Assistant' },
  { id: 'j4', detachment_id: 'd-echo', employee_id: 'e4', position: 'Detachment Commander' },
  // a position the grouping never reads — must not influence anything
  { id: 'j5', detachment_id: 'd-bravo', employee_id: 'e4', position: 'Supervisor' },
]

const IDOFS: Row[] = [
  idof('d-alpha', 2, 1),      // DS 2×12×7 = 168, NS 1×12×7 = 84
  idof('d-bravo', 1, 0, 8),   // DS 56, NS 0
  idof('d-charlie', 3, 2),    // DS 252, NS 168
  idof('d-delta', 1, 1),      // DS 84, NS 84
  idof('d-echo', 1, 0),       // DS 84, NS 0
]

const DTR: Row[] = [
  { detachment_id: 'd-alpha', ds_actual_hrs: 160, ns_actual_hrs: 90 },
  { detachment_id: 'd-bravo', ds_actual_hrs: 60, ns_actual_hrs: 0 },
  { detachment_id: 'd-charlie', ds_actual_hrs: 250.5, ns_actual_hrs: 170 },
  { detachment_id: 'd-delta', ds_actual_hrs: 80, ns_actual_hrs: 80 },
  // d-echo has no DTR rows at all
]

// The same duty as dtr_entries rows (what manhour_shift_cells groups): one DS and one NS row per store on the first day.
const duty = (det: string, shift: 'DS' | 'NS', hours: number, date = PERIOD.periodStart): Row =>
  ({ id: `${det}-${shift}-${date}`, detachment_id: det, work_date: date, shift, hours_rendered: hours })
const DUTY_ROWS: Row[] = DTR.flatMap((r) => [
  duty(r.detachment_id as string, 'DS', r.ds_actual_hrs as number),
  duty(r.detachment_id as string, 'NS', r.ns_actual_hrs as number),
])

// What store_group_sa_keys would answer for every visible store (Migration C).
const SA_KEY_ROWS: Row[] = [
  { detachment_id: 'd-alpha', sa_key: 'e2', sa_name_raw: null },               // 'sa'-type beats the supervisor (D6)
  { detachment_id: 'd-bravo', sa_key: 'raw:dee lim', sa_name_raw: ' Dee Lim ' },
  { detachment_id: 'd-charlie', sa_key: 'unassigned', sa_name_raw: null },
  { detachment_id: 'd-delta', sa_key: 'e3', sa_name_raw: null },               // clientless store keeps its SA
  { detachment_id: 'd-echo', sa_key: 'unassigned', sa_name_raw: null },
]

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

function world(over: Partial<World> = {}): World {
  const w: World = {
    tables: {
      detachments: DETACHMENTS,
      clients: [{ id: 'c-ps', name: 'Planet Sports' }],
      detachment_supervisors: JUNCTION,
      employees: EMPLOYEES,
      idof_entries: IDOFS,
      dtr_entries: DUTY_ROWS,
      payroll_periods: [],
    },
    rpc: {
      manhour_shift_cells: (a) => ({ data: shiftCells(w.tables.dtr_entries, a), error: null }),
      store_group_sa_keys: (a) => ({
        data: SA_KEY_ROWS.filter((r) => (a.p_detachment_ids as string[]).includes(r.detachment_id as string)),
        error: null,
      }),
    },
    ...over,
  }
  return w
}

async function load(w: World, clientName: string | null = null, over: { periodEnd?: string } = {}) {
  return loadManhourDeviationData({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    supabase: fakeSupabase(w) as any,
    userId: 'u1', isAdmin: true, isSA: false, clientName, ...PERIOD, ...over,
  })
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0)

// ── Totals: these must not change when only the SA headings do ──────────
describe('loadManhourDeviationData — totals (unchanged by the SA-heading rule)', () => {
  it('every store lands exactly once, with its own authorized + actual hours', async () => {
    const { blocks } = await load(world())
    const byName = Object.fromEntries(blocks.map((b) => [b.name, b]))
    expect(blocks).toHaveLength(5)
    expect(new Set(blocks.map((b) => b.id)).size).toBe(5)
    const pick = (n: string) => ({
      dsAuth: byName[n].dsAuthHrs, nsAuth: byName[n].nsAuthHrs,
      dsAct: byName[n].dsActualHrs, nsAct: byName[n].nsActualHrs,
    })
    expect(pick('Alpha')).toEqual({ dsAuth: 168, nsAuth: 84, dsAct: 160, nsAct: 90 })
    expect(pick('Bravo')).toEqual({ dsAuth: 56, nsAuth: 0, dsAct: 60, nsAct: 0 })
    expect(pick('Charlie')).toEqual({ dsAuth: 252, nsAuth: 168, dsAct: 250.5, nsAct: 170 })
    expect(pick('Delta')).toEqual({ dsAuth: 84, nsAuth: 84, dsAct: 80, nsAct: 80 })
    expect(pick('Echo')).toEqual({ dsAuth: 84, nsAuth: 0, dsAct: 0, nsAct: 0 })
  })

  it('grand totals (DS + NS, authorized + actual) across all clients', async () => {
    const { blocks } = await load(world())
    expect(sum(blocks.map((b) => b.dsAuthHrs))).toBe(168 + 56 + 252 + 84 + 84)
    expect(sum(blocks.map((b) => b.nsAuthHrs))).toBe(84 + 0 + 168 + 84 + 0)
    expect(sum(blocks.map((b) => b.dsActualHrs))).toBe(160 + 60 + 250.5 + 80 + 0)
    expect(sum(blocks.map((b) => b.nsActualHrs))).toBe(90 + 0 + 170 + 80 + 0)
    expect(sum(blocks.map((b) => b.dsAuthHrs))).toBe(644)
    expect(sum(blocks.map((b) => b.nsAuthHrs))).toBe(336)
    expect(sum(blocks.map((b) => b.dsActualHrs))).toBe(550.5)
    expect(sum(blocks.map((b) => b.nsActualHrs))).toBe(340)
  })

  it('scoped to one client the clientless store drops out, and the other totals are untouched', async () => {
    const { blocks } = await load(world(), 'Planet Sports')
    // the fake applies the real client_id filter, so Delta (client_id null) is absent
    expect(blocks.map((b) => b.name)).toEqual(['Alpha', 'Bravo', 'Charlie', 'Echo'])
    expect(sum(blocks.map((b) => b.dsAuthHrs))).toBe(168 + 56 + 252 + 84)
    expect(sum(blocks.map((b) => b.nsAuthHrs))).toBe(84 + 168)
    expect(sum(blocks.map((b) => b.dsActualHrs))).toBe(160 + 60 + 250.5)
    expect(sum(blocks.map((b) => b.nsActualHrs))).toBe(90 + 170)
  })

  it('a single-store filter keeps that store\'s numbers', async () => {
    const { blocks } = await loadManhourDeviationData({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      supabase: fakeSupabase(world()) as any,
      userId: 'u1', isAdmin: true, isSA: false, clientName: null, detFilter: 'd-charlie', ...PERIOD,
    })
    expect(blocks).toHaveLength(1)
    expect([blocks[0].dsAuthHrs, blocks[0].dsActualHrs, blocks[0].nsAuthHrs, blocks[0].nsActualHrs]).toEqual([252, 250.5, 168, 170])
  })
})

// ── Period options ──────────────────────────────────────────────────────
describe('loadManhourDeviationData — payroll period options', () => {
  it('cut-offs loaded a year ahead do not push the current period out of the list', async () => {
    const batches = ['b1', 'b2', 'b3', 'b4'] // 4 × 24 future rows fill the read's limit of 96 on their own
    const months = ['2026-10', '2026-11', '2026-12', ...Array.from({ length: 9 }, (_, i) => `2027-0${i + 1}`)]
    const periods = batches.flatMap((batch_id) => [
      '2026-09-01', '2026-09-16', ...months.flatMap((m) => [`${m}-01`, `${m}-16`]),
    ].map((start_date) => ({
      id: `${batch_id}-${start_date}`, batch_id, start_date,
      end_date: `${start_date.slice(0, 8)}${start_date.endsWith('01') ? '15' : '28'}`,
    })))
    const w = world()
    w.tables = { ...w.tables, detachments: batches.map((b) => det(`d-${b}`, b, { batch_id: b })), payroll_periods: periods }
    const r = await loadManhourDeviationData({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      supabase: fakeSupabase(w) as any,
      userId: 'u1', isAdmin: true, isSA: false, clientName: null, defaultPeriodMode: 'currentPayroll',
    })
    expect(r.periodStart).toBe('2026-09-16')
    expect(r.periods.map((p) => p.start)).toEqual(['2026-09-16', '2026-09-01'])
  })
})

// ── Headings: the part the E6 change is allowed to move ─────────────────
describe('loadManhourDeviationData — SA headings (one canonical rule, D6)', () => {
  it('every store takes its heading from the SQL key: the sa-type SA beats a supervisor, raw names merge, clientless stores keep their SA', async () => {
    const { blocks, saBucketsError } = await load(world())
    expect(saBucketsError).toBeNull()
    const h = Object.fromEntries(blocks.map((b) => [b.name, { saKey: b.saKey, saName: b.saName }]))
    expect(h.Alpha).toEqual({ saKey: 'e2', saName: 'Ana Reyes' })                 // was the supervisor Sam, before D6
    expect(h.Bravo).toEqual({ saKey: 'raw:dee lim', saName: 'Dee Lim' })          // key is the normalized form
    expect(h.Charlie).toEqual({ saKey: 'unassigned', saName: 'Unassigned' })
    expect(h.Delta).toEqual({ saKey: 'e3', saName: 'Cora Diaz' })                 // client_id is null; still under its SA
  })

  it('asks the key RPC once, for exactly the visible stores', async () => {
    const w = world()
    const spy = vi.spyOn(w.rpc, 'store_group_sa_keys')
    await load(w, 'Planet Sports')
    expect(spy).toHaveBeenCalledTimes(1)
    expect((spy.mock.calls[0][0].p_detachment_ids as string[]).sort()).toEqual(['d-alpha', 'd-bravo', 'd-charlie', 'd-echo'])
  })

  it('a store the key leaves unassigned still reads as its Detachment Commander\'s site (owner decision 2026-10-06)', async () => {
    const { blocks } = await load(world())
    const echo = blocks.find((b) => b.name === 'Echo')!
    expect({ saKey: echo.saKey, saName: echo.saName }).toEqual({ saKey: 'dc:e4', saName: 'Dan Cruz' })
  })

  it('a store missing from the key rows is Unassigned with its hours kept, and one warning says so', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const w = world()
    w.rpc.store_group_sa_keys = () => ({ data: SA_KEY_ROWS.filter((r) => r.detachment_id !== 'd-bravo'), error: null })
    const { blocks, saBucketsError } = await load(w)
    const bravo = blocks.find((b) => b.name === 'Bravo')!
    expect(saBucketsError).toBeNull()
    expect({ saKey: bravo.saKey, saName: bravo.saName }).toEqual({ saKey: 'unassigned', saName: 'Unassigned' })
    expect([bravo.dsAuthHrs, bravo.dsActualHrs]).toEqual([56, 60])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).not.toMatch(/\d/) // constant message: the count rides in the structured arg
    expect(warn.mock.calls[0][1]).toEqual({ count: 1 })
    warn.mockRestore()
  })

  it('a failed Detachment Commander read degrades: one console.error, no DC heading, every store and hour kept', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const sb = fakeSupabase(world())
    const realFrom = sb.from
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sb.from = ((table: string): any => {
      const q = realFrom(table)
      if (table !== 'detachment_supervisors') return q
      let isDcRead = false
      const realEq = q.eq
      q.eq = (col: string, v: unknown) => { if (col === 'position' && v === 'Detachment Commander') isDcRead = true; return realEq(col, v) }
      const realThen = q.then
      q.then = (res: (r: Result) => unknown, rej?: (e: unknown) => unknown) =>
        isDcRead ? Promise.resolve({ data: null, error: { message: 'dc down' } } as Result).then(res, rej) : realThen(res, rej)
      return q
    })
    const { blocks, saBucketsError } = await loadManhourDeviationData({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      supabase: sb as any, userId: 'u1', isAdmin: true, isSA: false, clientName: null, ...PERIOD,
    })
    expect(saBucketsError).toBeNull()
    expect(blocks).toHaveLength(5)
    const echo = blocks.find((b) => b.name === 'Echo')!
    expect({ saKey: echo.saKey, saName: echo.saName }).toEqual({ saKey: 'unassigned', saName: 'Unassigned' })   // canonical key, no DC heading
    expect(blocks.find((b) => b.name === 'Alpha')!.saKey).toBe('e2')                                            // the SA headings are untouched
    expect(sum(blocks.map((b) => b.dsAuthHrs))).toBe(644)
    expect(err).toHaveBeenCalledTimes(1)
    err.mockRestore()
  })

  it('an RPC error surfaces as saBucketsError; every store is still listed, hours intact, headings Unassigned', async () => {
    const w = world()
    w.rpc.store_group_sa_keys = () => ({ data: null, error: { message: 'rpc down' } })
    const { blocks, saBucketsError } = await load(w)
    expect(saBucketsError).toBe('rpc down')
    expect(blocks).toHaveLength(5)
    expect(new Set(blocks.map((b) => b.saKey))).toEqual(new Set(['unassigned']))   // no half-and-half (no DC heading on Echo)
    expect(sum(blocks.map((b) => b.dsAuthHrs))).toBe(644)
    expect(sum(blocks.map((b) => b.nsAuthHrs))).toBe(336)
    expect(sum(blocks.map((b) => b.dsActualHrs))).toBe(550.5)
    expect(sum(blocks.map((b) => b.nsActualHrs))).toBe(340)
  })
})

// ── Only finished days, only served days ────────────────────────────────
describe('loadManhourDeviationData — what is counted', () => {
  it('a window ending today counts neither today\'s authorization nor today\'s duty', async () => {
    const w = world()
    w.tables.dtr_entries = [...DUTY_ROWS, duty('d-alpha', 'DS', 12, TODAY)]
    const { blocks, periodEnd, countedThrough } = await load(w, null, { periodEnd: TODAY })
    const alpha = blocks.find((b) => b.name === 'Alpha')!
    expect([alpha.dsAuthHrs, alpha.dsActualHrs]).toEqual([168, 160])
    expect([periodEnd, countedThrough]).toEqual([TODAY, '2026-09-20'])
    // 160 h filed on one 24 h day, nothing on the other six
    expect(alpha.dsGap).toEqual({ noRecordHrs: 144, shortHrs: 0, noEndReportHrs: 0, extraHrs: 136 })
  })

  it('last night is left out until the store window end + 2 h, then counted', async () => {
    const w = world()
    w.tables.detachments = DETACHMENTS.map((d) => (d.id === 'd-alpha' ? { ...d, duty_ns_start: '18:00:00', duty_ns_end: '06:00:00' } : d))
    w.tables.dtr_entries = [...DUTY_ROWS, duty('d-alpha', 'NS', 12, '2026-09-20')]
    const at = async (time: string) => {
      clock.now = Date.parse(`2026-09-21T${time}:00+08:00`)
      const r = await load(w, null, { periodEnd: TODAY })
      const alpha = r.blocks.find((b) => b.name === 'Alpha')!
      return { auth: alpha.nsAuthHrs, actual: alpha.nsActualHrs, noRecord: alpha.nsGap?.noRecordHrs, open: [r.blocks.filter((b) => b.dsPending).length, r.blocks.filter((b) => b.nsPending).length] }
    }
    const before = await at('07:59')
    const alphaIn = await at('08:00')
    const allIn = await at('10:00')
    clock.now = Date.parse('2026-09-21T12:00:00+08:00')
    // Alpha, Charlie and Delta have night posts; only Alpha has a window, the other two wait until 10:00.
    expect(before).toEqual({ auth: 72, actual: 90, noRecord: 60, open: [0, 3] })
    expect(alphaIn).toEqual({ auth: 84, actual: 102, noRecord: 60, open: [0, 2] })
    expect(allIn).toEqual({ auth: 84, actual: 102, noRecord: 60, open: [0, 0] })
  })

  it('a duty read that crosses the cut is judged at the time it started, not after it', async () => {
    const w = world()
    w.tables.detachments = DETACHMENTS.map((d) => (d.id === 'd-alpha' ? { ...d, duty_ns_start: '18:00:00', duty_ns_end: '06:00:00' } : d))
    const read = w.rpc.manhour_shift_cells
    // Outside a page render (the PDF export) the clock is not frozen: it passes 08:00 while the duty is being read.
    w.rpc.manhour_shift_cells = (a) => { const r = read(a); clock.now = Date.parse('2026-09-21T08:00:01+08:00'); return r }
    clock.now = Date.parse('2026-09-21T07:59:59+08:00')
    const r = await load(w, null, { periodEnd: TODAY })
    clock.now = Date.parse('2026-09-21T12:00:00+08:00')
    const alpha = r.blocks.find((b) => b.name === 'Alpha')!
    expect({ auth: alpha.nsAuthHrs, noRecord: alpha.nsGap?.noRecordHrs, open: [r.blocks.filter((b) => b.dsPending).length, r.blocks.filter((b) => b.nsPending).length] }).toEqual({ auth: 72, noRecord: 60, open: [0, 3] })
  })

  it('a just-closed store whose only shift is still running is counted as waiting', async () => {
    const w = world()
    w.tables.detachments = [det('d-fox', 'Foxtrot', { status: 'terminated', end_date: '2026-09-20', duty_ns_start: '18:00:00', duty_ns_end: '06:00:00' })]
    w.tables.idof_entries = [idof('d-fox', 0, 1)]
    clock.now = Date.parse('2026-09-21T07:00:00+08:00')
    const r = await loadManhourDeviationData({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      supabase: fakeSupabase(w) as any,
      userId: 'u1', isAdmin: true, isSA: false, clientName: null, periodStart: '2026-09-20', periodEnd: '2026-09-20',
    })
    clock.now = Date.parse('2026-09-21T12:00:00+08:00')
    expect({ listed: r.blocks.map((b) => b.name), open: [r.blocks.filter((b) => b.dsPending).length, r.blocks.filter((b) => b.nsPending).length] }).toEqual({ listed: ['Foxtrot'], open: [0, 1] })
  })

  it('a closed store with an open IDOF adds nothing after its last served day, is dropped when idle, and is named', async () => {
    const closed = (id: string, name: string, end_date: string | null) => det(id, name, { status: 'terminated', end_date })
    const w = world()
    w.tables.detachments = [
      ...DETACHMENTS,
      closed('d-fox', 'Foxtrot', '2026-09-17'),   // last served Thursday of the window
      closed('d-golf', 'Golf', '2026-09-01'),     // closed before the window, duty still filed there
      closed('d-hotel', 'Hotel', null),           // legacy close with no date, idle
    ]
    w.tables.idof_entries = [...IDOFS, idof('d-fox', 1, 0), idof('d-golf', 1, 0), idof('d-hotel', 1, 0)]
    w.tables.detachment_closures = [{ id: 'c1', detachment_id: 'd-fox', closed_from: '2026-09-15', closed_to: '2026-09-15' }]
    w.tables.dtr_entries = [...DUTY_ROWS, duty('d-golf', 'DS', 12)]
    const { blocks, closedStoresWithIdofHours } = await load(w)
    const byName = Object.fromEntries(blocks.map((b) => [b.name, b]))
    expect(byName.Foxtrot.dsAuthHrs).toBe(36)   // 14th, 16th, 17th
    const golf = byName.Golf
    expect([golf.dsAuthHrs, golf.dsActualHrs, golf.dsHeadcount, golf.dsHrsDaily]).toEqual([0, 12, 0, 0])
    expect(byName.Hotel).toBeUndefined()
    expect(closedStoresWithIdofHours.map((s) => s.name)).toEqual(['Foxtrot', 'Golf', 'Hotel'])
  })
})
