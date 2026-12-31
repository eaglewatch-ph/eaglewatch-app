import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { buildSoundoffPageData } from '../soundoff-page-data'
import { storeCoverage } from '../shift-coverage'
import { shiftLabel } from '../shift-status'

vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: async () => new Map() }))
// The read of the same guards' sound-offs at every store uses the service-role client: the same fake, unfiltered by store.
const admin = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => admin.client }))

// Shift statuses follow the shift's own window, not the calendar day. The fake applies the filters the loader sends
// (eq / in / gte / gt / lte / lt / order / limit), so a row outside the read window really is not returned.

type Row = Record<string, unknown>

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const
const D = '2026-10-06' // a Tuesday
const NEXT = '2026-10-07'

const idof = (ds: number, ns: number) => ({
  id: 'idof-d1', detachment_id: 'd1', post_type: 'permanent', request_type: 'increase', start_date: '2026-01-01', end_date: null,
  ...Object.fromEntries(DAYS.flatMap((d) => [[`${d}_ds_count`, ds], [`${d}_ns_count`, ns]])),
  hours_per_day: 12, shift: 'day',
})
const det = (over: Row = {}) => ({
  id: 'd1', name: 'Store 1', city: 'Iloilo', area: null, store_group: 1, status: 'operational', end_date: null, start_date: null,
  ds_count: 0, ns_count: 0, duty_ds_start: '07:00:00', duty_ds_end: '19:00:00', duty_ns_start: '19:00:00', duty_ns_end: '07:00:00',
  shift_cutoff_time: null, ...over,
})
const so = (id: string, type: string, shift: string, submitted_at: string, over: Row = {}): Row => ({
  id, guard_id: 'g1', detachment_id: 'd1', type, shift, hours_rendered: type === 'end' ? 12 : null, photo_url: null, photo_source: null,
  latitude: null, longitude: null, submitted_at, updated_at: null, submitted_by: 'u-g1', filed_on_behalf: false, last_edited_by: null,
  edit_reason_code: null, edit_reason_detail: null, deleted_at: null, employees: { full_name: 'Guard A' }, ...over,
})

type Query = { table: string; filters: string[] }

function fake(tables: Record<string, Row[]>, opts: { fail?: (q: Query) => boolean } = {}) {
  const queries: Query[] = []
  const chain = (table: string): unknown => {
    const q: Query = { table, filters: [] }
    queries.push(q)
    const tests: ((r: Row) => boolean)[] = []
    const orders: { col: string; asc: boolean }[] = []
    let range: [number, number] | null = null
    let limit: number | null = null
    const at = (v: unknown) => Date.parse(String(v))
    const proxy: unknown = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === 'then') {
          return (res: (v: unknown) => unknown) => {
            if (opts.fail?.(q)) return res({ data: null, error: { message: 'read failed' }, status: 500 })
            let rows = (tables[table] ?? []).filter((r) => tests.every((t) => t(r)))
            for (const o of [...orders].reverse()) rows = [...rows].sort((a, b) => String(a[o.col]).localeCompare(String(b[o.col])) * (o.asc ? 1 : -1))
            if (range) rows = rows.slice(range[0], range[1] + 1)
            if (limit !== null) rows = rows.slice(0, limit)
            return res({ data: rows, error: null, status: 200 })
          }
        }
        if (prop === 'single' && table === 'clients') return () => Promise.resolve({ data: { id: 'c1' }, error: null })
        return (col: string, v: unknown, extra?: { ascending?: boolean }) => {
          if (prop === 'eq' && table === 'guard_soundoffs') { q.filters.push(`eq:${col}`); tests.push((r) => r[col] === v) }
          if (prop === 'in') { q.filters.push(`in:${col}`); tests.push((r) => !(col in r) || (v as unknown[]).includes(r[col])) }
          if (prop === 'gte') { q.filters.push(`gte:${col}`); if (col === 'submitted_at') tests.push((r) => at(r[col]) >= at(v)) }
          if (prop === 'lte') { q.filters.push(`lte:${col}`); if (col === 'submitted_at') tests.push((r) => at(r[col]) <= at(v)) }
          if (prop === 'lt') { q.filters.push(`lt:${col}`); if (col === 'submitted_at') tests.push((r) => at(r[col]) < at(v)) }
          if (prop === 'order' && table === 'guard_soundoffs') orders.push({ col, asc: (v as { ascending?: boolean })?.ascending !== false })
          if (prop === 'range') range = [col as unknown as number, v as number]
          if (prop === 'limit') limit = col as unknown as number
          void extra
          return proxy
        }
      },
      apply() { return proxy },
    })
    return proxy
  }
  const client = {
    from: chain,
    rpc: vi.fn(async (name: string) => name === 'load_store_groups'
      ? { data: { branches: [], names: [], relievers: [] }, error: null }
      : { data: [], error: null }),
  }
  admin.client = client
  return { queries, client }
}

const tables = (soundoffs: Row[], ds = 0, ns = 1, detOver: Row = {}): Record<string, Row[]> => ({
  detachments: [det(detOver)], idof_entries: [idof(ds, ns)], guard_soundoffs: soundoffs,
})

const run = (sb: ReturnType<typeof fake>, dateStr: string) => buildSoundoffPageData({
  supabase: sb.client as never, clientName: 'McDonalds', userId: 'u1', isAdmin: true, isSA: false, dateStr,
})
const stores = (data: Awaited<ReturnType<typeof run>>) => data.saSections.flatMap((s) => s.groups.flatMap((g) => g.detachments))

/** `local` is a PHT wall clock "YYYY-MM-DDTHH:mm". */
const nowIs = (local: string) => vi.setSystemTime(new Date(`${local}:00+08:00`))

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }) })
afterEach(() => { vi.useRealTimers() })

describe('buildSoundoffPageData — statuses follow the shift window', () => {
  it('a night-only store at 3:20 PM is Due, not a missing Start, though last night ended this morning', async () => {
    nowIs(`${NEXT}T15:20`)
    const sb = fake(tables([
      so('s1', 'start', 'NS', `${D}T18:55:00+08:00`),
      so('e1', 'end', 'NS', `${NEXT}T07:05:00+08:00`),
    ]))
    const [store] = stores(await run(sb, NEXT))
    expect(store.nsStatus).toBe('due')
  })

  it('a night duty that ended at 7 AM next morning, seen the next day, is Completed', async () => {
    nowIs(`${NEXT}T15:20`)
    const sb = fake(tables([
      so('s1', 'start', 'NS', `${D}T18:55:00+08:00`),
      so('e1', 'end', 'NS', `${NEXT}T07:05:00+08:00`),
    ]))
    const [store] = stores(await run(sb, D))
    expect(store.nsStatus).toBe('completed')
  })

  it("keeps tomorrow's Start and day-off off the page", async () => {
    nowIs('2026-10-12T12:00')
    const sb = fake(tables([
      so('s2', 'start', 'NS', `${NEXT}T18:55:00+08:00`),
      so('o1', 'day_off', 'DS', `${NEXT}T06:00:00+08:00`, { guard_id: 'g2', employees: { full_name: 'Guard B' } }),
    ], 1, 1))
    const data = await run(sb, D)
    const [store] = stores(data)
    expect([store.dsStartList, store.nsStartList, store.dayOffGuards, store.onDutyGuards, data.saGroups]).toEqual([[], [], [], [], []])
  })

  it('pairs an End filed after the read window through the side read', async () => {
    nowIs('2026-10-12T12:00')
    const sb = fake(tables([
      so('s1', 'start', 'DS', `${D}T06:55:00+08:00`),
      so('e1', 'end', 'DS', '2026-10-09T08:00:00+08:00'),
    ], 1, 0))
    const [store] = stores(await run(sb, D))
    expect(store.dsStatus).toBe('completed')
    expect(store.dsEndList.map((s) => s.id)).toEqual(['e1'])
  })

  it('a failed side read says Could not check the End, never No End', async () => {
    nowIs('2026-10-12T12:00')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const sb = fake(tables([so('s1', 'start', 'DS', `${D}T06:55:00+08:00`)], 1, 0), {
      fail: (q) => q.table === 'guard_soundoffs' && q.filters.includes('eq:guard_id'),
    })
    const [store] = stores(await run(sb, D))
    expect(store.dsStatus).toBe('end_unchecked')
    vi.restoreAllMocks()
  })

  it('a past night the day guard covered counts as full in the tiles', async () => {
    nowIs('2026-10-12T12:00')
    const sb = fake(tables([
      so('s1', 'start', 'DS', `${D}T06:55:00+08:00`),
      so('e1', 'end', 'DS', `${NEXT}T07:05:00+08:00`, { hours_rendered: 24 }),
    ], 1, 1))
    const data = await run(sb, D)
    const [store] = stores(data)
    expect(store.nsStatus).toBe('covered_by_day')
    expect(storeCoverage(store, 'past')).toEqual({ state: 'full', have: 2, required: 2 })
    expect(data.stats.fullCount).toBe(1)
  })

  it('a past night of one night guard and a day guard who stayed counts 2 of 2, and says so', async () => {
    nowIs('2026-10-12T12:00')
    const b = { guard_id: 'g2', employees: { full_name: 'Guard B' } }
    const sb = fake(tables([
      so('s1', 'start', 'DS', `${D}T06:55:00+08:00`),
      so('e1', 'end', 'DS', `${NEXT}T07:05:00+08:00`, { hours_rendered: 24 }),
      so('s2', 'start', 'NS', `${D}T18:50:00+08:00`, b),
      so('e2', 'end', 'NS', `${NEXT}T07:02:00+08:00`, b),
    ], 0, 2))
    const [store] = stores(await run(sb, D))
    expect(storeCoverage(store, 'past')).toEqual({ state: 'full', have: 2, required: 2 })
    expect(shiftLabel('short_reported', { ...store.nsShift, required: 3 })).toBe('2 of 3 covered')
    expect(shiftLabel('short_at_end', { ...store.nsShift, atEnd: 0 })).toBe('1 of 2 at the end')
  })

  it("lists a day off filed after this morning's End of last night's duty", async () => {
    nowIs(`${NEXT}T15:20`)
    const sb = fake(tables([
      so('s1', 'start', 'NS', `${D}T18:55:00+08:00`),
      so('e1', 'end', 'NS', `${NEXT}T07:05:00+08:00`),
      so('o1', 'day_off', 'NS', `${NEXT}T08:00:00+08:00`),
    ]))
    const data = await run(sb, NEXT)
    const [store] = stores(data)
    expect(store.dayOffGuards).toEqual(['Guard A'])
    expect(data.saGroups.flatMap((g) => g.guards.map((guard) => guard.guardName))).toEqual(['Guard A'])
  })

  it("after midnight the phone card names last night's guard under a full badge", async () => {
    nowIs(`${NEXT}T01:00`)
    const sb = fake(tables([so('s1', 'start', 'NS', `${D}T18:55:00+08:00`)]))
    const [store] = stores(await run(sb, NEXT))
    expect(storeCoverage(store, 'today')).toMatchObject({ state: 'full' })
    expect(store.onDutyGuards).toEqual([{ name: 'Guard A', startTime: `${D}T18:55:00+08:00`, shift: 'NS' }])
  })

  it('a guard who started before the shift begins is already named on the phone card', async () => {
    nowIs(`${D}T18:57`)
    const sb = fake(tables([so('s1', 'start', 'NS', `${D}T18:50:00+08:00`)]))
    const [store] = stores(await run(sb, D))
    expect(store.onDutyGuards).toEqual([{ name: 'Guard A', startTime: `${D}T18:50:00+08:00`, shift: 'NS' }])
  })

  it('a guard who started and ended today is no longer named as on duty', async () => {
    nowIs(`${D}T15:00`)
    const sb = fake(tables([
      so('s1', 'start', 'DS', `${D}T06:55:00+08:00`),
      so('e1', 'end', 'DS', `${D}T13:00:00+08:00`, { hours_rendered: 6 }),
    ], 1, 0))
    const [store] = stores(await run(sb, D))
    expect(store.onDutyGuards).toEqual([])
  })

  it('an End here that closes a Start at a store outside the list is not Start missing', async () => {
    nowIs('2026-10-12T12:00')
    const sb = fake(tables([
      so('away', 'start', 'DS', `${D}T06:53:00+08:00`, { detachment_id: 'd-other' }),
      so('e1', 'end', 'DS', `${D}T19:00:00+08:00`),
    ], 1, 0))
    const [store] = stores(await run(sb, D))
    expect(store.dsStatus).toBe('no_start')
    expect(store.dsShift.findings).toContainEqual({ kind: 'closes_other_store', guard: 'Guard A' })
    expect(JSON.stringify(store)).not.toMatch(/away|d-other|06:53/)
  })

  it('a failed read of the other stores says Could not check, never No End', async () => {
    nowIs('2026-10-12T12:00')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const sb = fake(tables([so('s1', 'start', 'DS', `${D}T06:55:00+08:00`)], 1, 0), {
      fail: (q) => q.table === 'guard_soundoffs' && q.filters.includes('lte:submitted_at'),
    })
    const [store] = stores(await run(sb, D))
    expect(store.dsStatus).toBe('end_unchecked')
    vi.restoreAllMocks()
  })

  it('a morning End whose Start is older than the window is not a missing Start', async () => {
    nowIs(`${NEXT}T15:20`)
    // Filed the morning of the viewed date's eve: it closes a night that began before the read window.
    const sb = fake(tables([
      so('s0', 'start', 'NS', '2026-10-04T18:55:00+08:00'),
      so('e0', 'end', 'NS', '2026-10-05T07:05:00+08:00'),
    ]))
    const [store] = stores(await run(sb, D))
    expect(store.nsStatus).toBe('no_start')
    expect(store.nsEndList).toEqual([])
  })

  it('a local End filed between the two reads is not reported as filed at another store', async () => {
    nowIs('2026-10-12T12:00')
    const soundoffs = [so('s1', 'start', 'DS', `${D}T06:55:00+08:00`)]
    // Staff backfill the End (noon stamp) after the page's first read, just before the read of every store runs.
    let filed = false
    const sb = fake(tables(soundoffs, 1, 0), {
      fail: (q) => {
        if (!filed && q.filters.includes('lte:submitted_at')) {
          filed = true
          soundoffs.push(so('e1', 'end', 'DS', `${D}T12:00:00+08:00`, { filed_on_behalf: true }))
        }
        return false
      },
    })
    const [store] = stores(await run(sb, D))
    expect(filed).toBe(true)
    expect(store.dsShift.findings).not.toContainEqual({ kind: 'ended_other_store', guard: 'Guard A' })
    expect(store.dsStatus).toBe('no_end')
  })

  it('a guard with filings between the two reads is not paired across stores', async () => {
    nowIs('2026-10-12T12:00')
    const soundoffs = [so('s1', 'start', 'DS', `${D}T07:00:00+08:00`)]
    // A second Start here and its End at another store are both filed after the page's first read.
    let filed = false
    const sb = fake(tables(soundoffs, 1, 0), {
      fail: (q) => {
        if (!filed && q.filters.includes('lte:submitted_at')) {
          filed = true
          soundoffs.push(
            so('s2', 'start', 'DS', `${D}T12:00:00+08:00`, { filed_on_behalf: true }),
            so('away', 'end', 'DS', `${D}T19:00:00+08:00`, { detachment_id: 'd-other', filed_on_behalf: true }),
          )
        }
        return false
      },
    })
    const [store] = stores(await run(sb, D))
    expect(filed).toBe(true)
    expect(store.dsShift.findings).not.toContainEqual({ kind: 'ended_other_store', guard: 'Guard A' })
    expect(store.dsStatus).toBe('end_unchecked')
  })

  it("an End row security hides from the viewer still counts as filed at another store", async () => {
    nowIs('2026-10-12T12:00')
    const start = so('s1', 'start', 'DS', `${D}T06:55:00+08:00`)
    const viewer = fake(tables([start], 1, 0))
    // Built second, so it is the service-role client: it alone returns the other store's End.
    fake(tables([start, so('away', 'end', 'DS', `${D}T19:00:00+08:00`, { detachment_id: 'd-other' })], 1, 0))
    const [store] = stores(await run(viewer, D))
    expect(store.dsShift.findings).toContainEqual({ kind: 'ended_other_store', guard: 'Guard A' })
  })

  it('the day-off panel lists the guard who is off, not a same-named guard who reported', async () => {
    nowIs(`${D}T12:00`)
    const twin = { guard_id: 'g2' }
    const data = await run(fake(tables([
      so('o0', 'day_off', 'DS', `${D}T05:00:00+08:00`),
      so('o1', 'day_off', 'DS', `${D}T05:30:00+08:00`),
      so('o2', 'day_off', 'DS', `${D}T05:45:00+08:00`, twin),
      so('s2', 'start', 'DS', `${D}T06:55:00+08:00`, twin),
    ], 1, 0)), D)
    expect(data.saGroups.flatMap((g) => g.guards.map((guard) => guard.submittedAt))).toEqual([`${D}T05:30:00+08:00`])
    expect(data.dayOffTotal).toBe(1)
  })
})

describe('buildSoundoffPageData — the night window of the incident reports', () => {
  const report = { id: 'u1', guard_id: 'g9', detachment_id: 'd1', incident_date: `${NEXT}T02:00:00+08:00`, deleted_at: null }
  const sb = () => fake({ ...tables([so('s1', 'start', 'NS', `${D}T18:55:00+08:00`)]), guard_uirs: [report] })

  it("a 2 AM report counts for the night before, not the new date's night", async () => {
    nowIs(`${NEXT}T15:20`)
    const [today] = stores(await run(sb(), NEXT))
    expect(today.uirBy).toEqual({ DS: [], NS: [], LAST: ['g9'] })
    expect(today.nsUirCount).toBe(0)
    const [before] = stores(await run(sb(), D))
    expect(before.nsUirCount).toBe(1)
  })
})
