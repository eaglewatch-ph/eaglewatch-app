import { describe, it, expect, vi } from 'vitest'
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-05', getRequestNow: () => 0 }))
import type { IdofEntry } from '@/types/master-lists'
import { loadShiftRollup } from '../load-shift-rollup'
import { MCDO_CONFIG } from '../clients'
import type { AuthAsOfView } from '../auth-view'

// The rollup reads `detachments` with the server's client: each fake below answers the table there, and the client it
// hands to the loader throws on it.
const server = vi.hoisted(() => ({ from: null as null | ((table: string) => unknown) }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      if (table !== 'detachments') throw new Error(`unexpected server read of ${table}`)
      return server.from!(table)
    },
  }),
}))
function splitClients<T extends { from: (table: string) => unknown }>(db: T): T {
  server.from = db.from
  return {
    ...db,
    from: (table: string) => {
      if (table === 'detachments') throw new Error('unexpected read of detachments on the login client')
      return db.from(table)
    },
  }
}

/** A permanent day-shift IDOF row with a flat count on every weekday. */
function idof(count: number, start: string, detachmentId = 'd1'): IdofEntry & { detachment_id: string } {
  const days = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
  const ds = Object.fromEntries(days.map((d) => [`${d}_ds_count`, count]))
  const ns = Object.fromEntries(days.map((d) => [`${d}_ns_count`, 0]))
  return {
    detachment_id: detachmentId, request_type: 'increase', post_type: 'permanent', start_date: start, end_date: null,
    hours_per_day: 12, ...ds, ...ns,
  } as unknown as IdofEntry & { detachment_id: string }
}

const DET = {
  start_date: null, end_date: null,
  id: 'd1', name: 'McDo One', city: 'Manila', area: 'NCR', status: 'operational', franchise_owner: null,
  reliever_ratio: '5:1', sa_name_raw: null, shift_cutoff_time: null, ddo_shift_hours: null,
  duty_ds_start: '06:00:00', duty_ds_end: '18:00:00', duty_ns_start: null, duty_ns_end: null,
}

/**
 * Table-keyed fake: every chain method returns the same thenable, so any await resolves the table's rows
 * (fetchAllRows pages through .order/.range — a short page ends the loop). `errors[table]` makes that
 * table resolve `{ data: null, error }` like supabase-js does.
 */
function fakeSupabase(tables: Record<string, unknown[]>, errors: Record<string, string> = {}, onFrom?: (table: string, calls: [string, unknown[]][]) => void, rpcs: Record<string, unknown[] | { error: string }> = {}) {
  return splitClients({
    // The gated guard-phone RPCs (migration F2); an unlisted RPC answers no rows, `{ error }` makes it fail.
    rpc: (fn: string) => {
      const b: Record<string, unknown> = {}
      b.order = () => b
      b.range = () => b
      b.then = (resolve: (v: unknown) => void) => {
        const t = rpcs[fn]
        resolve(t && !Array.isArray(t) ? { data: null, error: { message: t.error } } : { data: t ?? [], error: null })
      }
      return b
    },
    from: (table: string) => {
      const calls: [string, unknown[]][] = []
      onFrom?.(table, calls)
      const b: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'neq', 'order', 'in', 'range', 'limit', 'gte', 'lte', 'maybeSingle']) b[m] = (...a: unknown[]) => { calls.push([m, a]); return b }
      b.then = (resolve: (v: { data: unknown[] | null; error: { message: string } | null }) => void) =>
        resolve(errors[table]
          ? { data: null, error: { message: errors[table] } }
          : { data: tables[table] ?? [], error: null })
      return b
    },
  })
}

// ledger: 1 guard since 2020, +2 more from 2026-10-01 (after the as-of date below)
const sb = () => fakeSupabase({
  detachments: [DET],
  idof_entries: [idof(1, '2020-01-01'), idof(2, '2026-10-01')],
})

const storeD1 = (roll: { auth: AuthAsOfView }) => roll.auth.stores.find((s) => s.id === 'd1')!

describe('loadShiftRollup — authorized as of', () => {
  it('no authAsOf → auth is today’s authorized figures, isToday', async () => {
    const roll = await loadShiftRollup(sb(), MCDO_CONFIG)
    expect(roll.refDate).toBe('2026-10-05')
    expect(roll.auth.isToday).toBe(true)
    expect(roll.auth.asOf).toBe('2026-10-05')
    expect(roll.auth.authManHours).toEqual(roll.agg.authManHours)
    expect(roll.auth.idofPosts).toEqual(roll.agg.idofPosts)
    expect(roll.auth.relievers).toEqual(roll.agg.relievers)
    expect(roll.auth.relieverTotal).toBe(roll.agg.relieverTotal)
    expect(storeD1(roll)).toMatchObject({ authDayToday: 3, authNightToday: 0, authManHoursDay: 36 })
  })

  it('authAsOf equal to today behaves like omitting it', async () => {
    const roll = await loadShiftRollup(sb(), MCDO_CONFIG, { authAsOf: '2026-10-05' })
    expect(roll.auth.isToday).toBe(true)
    expect(storeD1(roll).authDayToday).toBe(3)
  })

  it('a past authAsOf excludes an IDOF increase that starts after it — today’s agg still includes it', async () => {
    const roll = await loadShiftRollup(sb(), MCDO_CONFIG, { authAsOf: '2026-09-15' })
    expect(roll.auth.asOf).toBe('2026-09-15')
    expect(roll.auth.isToday).toBe(false)
    // as-of: only the 2020 line (1 guard × 12h)
    expect(storeD1(roll)).toMatchObject({ authDayToday: 1, authNightToday: 0, authManHoursDay: 12 })
    expect(roll.auth.authManHours.find((m) => m.region === 'Combined')!.cell.total).toBe(12)
    expect(roll.auth.idofPosts.find((p) => p.region === 'Combined')).toMatchObject({ day: 1, night: 0 })
    expect(roll.auth.relieverTotal).toBe(0.2) // 1 guard ÷ 5:1
    // today: unchanged
    expect(roll.perStore[0].authDayToday).toBe(3)
    expect(roll.agg.authManHoursTotal).toBe(36)
    expect(roll.agg.relieverTotal).toBe(0.6)
    expect(roll.refDate).toBe('2026-10-05')
  })

  it('before the first IDOF line everything authorized is zero (no lower bound)', async () => {
    const roll = await loadShiftRollup(sb(), MCDO_CONFIG, { authAsOf: '2019-01-01' })
    expect(storeD1(roll).authDayToday).toBe(0)
    expect(roll.auth.idofPosts.find((p) => p.region === 'Combined')).toMatchObject({ day: 0, night: 0 })
  })
})

// A store that closed on 2026-09-14 (permanent DS 1 line since 2020) next to the open d1.
const CLOSED = { ...DET, id: 't1', name: 'McDo Closed', status: 'terminated', end_date: '2026-09-14' }
const UNDATED = { ...DET, id: 't2', name: 'McDo Undated', status: 'terminated', end_date: null }
const sbWithClosed = (extra: unknown[] = [CLOSED]) => fakeSupabase({
  detachments: [DET, ...extra],
  idof_entries: [idof(1, '2020-01-01'), idof(2, '2026-10-01'), idof(1, '2020-01-01', 't1'), idof(1, '2020-01-01', 't2')],
})
const combinedTotal = (r: Awaited<ReturnType<typeof loadShiftRollup>>) =>
  r.auth.authManHours.find((m) => m.region === 'Combined')!.cell.total

// A store that reopened after a closed period 2026-09-02..2026-09-30 (status operational, no end_date).
const REOPENED = { ...DET, id: 'r1', name: 'McDo Reopened' }
const CLOSURE = { id: 1, detachment_id: 'r1', closed_from: '2026-09-02', closed_to: '2026-09-30' }
const sbWithClosures = (opts: { errors?: Record<string, string>; onFrom?: Parameters<typeof fakeSupabase>[2]; closures?: unknown[]; dets?: unknown[] } = {}) => fakeSupabase({
  detachments: opts.dets ?? [DET, REOPENED],
  idof_entries: [idof(1, '2020-01-01'), idof(1, '2020-01-01', 'r1')],
  detachment_closures: opts.closures ?? [CLOSURE],
}, opts.errors, opts.onFrom)

describe('loadShiftRollup — closed periods', () => {
  it('a past date inside a closure leaves the reopened store out and counts it', async () => {
    const roll = await loadShiftRollup(sbWithClosures(), MCDO_CONFIG, { authAsOf: '2026-09-15' })
    expect(roll.auth.stores.map((s) => s.id)).toEqual(['d1'])
    expect(roll.auth.closedPeriod).toBe(1)
    expect(combinedTotal(roll)).toBe(12)
    // today's lists still carry the reopened store
    expect(roll.perStore.map((p) => p.id).sort()).toEqual(['d1', 'r1'])
  })

  it('a past date outside the closure keeps the store in', async () => {
    const before = await loadShiftRollup(sbWithClosures(), MCDO_CONFIG, { authAsOf: '2026-09-01' })
    expect(before.auth.stores.map((s) => s.id).sort()).toEqual(['d1', 'r1'])
    expect(before.auth.closedPeriod).toBe(0)
    const after = await loadShiftRollup(sbWithClosures(), MCDO_CONFIG, { authAsOf: '2026-10-01' })
    expect(after.auth.closedPeriod).toBe(0)
    expect(combinedTotal(after)).toBe(24)
  })

  it('reads closures only off-today, over every detachment id, selecting the four columns with id as the tiebreak', async () => {
    const closureQueries: [string, unknown[]][][] = []
    const onFrom = (table: string, calls: [string, unknown[]][]) => { if (table === 'detachment_closures') closureQueries.push(calls) }
    const asOf = await loadShiftRollup(sbWithClosures({ onFrom }), MCDO_CONFIG, { authAsOf: '2026-09-15' })
    expect(asOf.auth.closedPeriod).toBe(1)
    expect(closureQueries).toHaveLength(1) // 2 ids = one chunk
    const calls = closureQueries[0]
    expect(calls.find(([m]) => m === 'select')![1]).toEqual(['id, detachment_id, closed_from, closed_to'])
    expect(calls.find(([m]) => m === 'in')![1]).toEqual(['detachment_id', ['d1', 'r1']])
    expect(calls.filter(([m]) => m === 'order').map(([, a]) => a[0])).toContain('id')
  })

  it('never touches detachment_closures on the today path', async () => {
    const tables: string[] = []
    const onFrom = (table: string) => { tables.push(table) }
    await loadShiftRollup(sbWithClosures({ onFrom }), MCDO_CONFIG)
    await loadShiftRollup(sbWithClosures({ onFrom }), MCDO_CONFIG, { authAsOf: '2026-10-05' })
    expect(tables).not.toContain('detachment_closures')
  })

  it('pages the closure ids in chunks for a wide client (never one oversized .in())', async () => {
    const dets = Array.from({ length: 223 }, (_, i) => ({ ...DET, id: `w${String(i).padStart(3, '0')}`, name: `McDo ${i}` }))
    const closureQueries: [string, unknown[]][][] = []
    const onFrom = (table: string, calls: [string, unknown[]][]) => { if (table === 'detachment_closures') closureQueries.push(calls) }
    await loadShiftRollup(sbWithClosures({ dets, closures: [], onFrom }), MCDO_CONFIG, { authAsOf: '2026-09-15' })
    const sizes = closureQueries.map((q) => (q.find(([m]) => m === 'in')![1][1] as string[]).length)
    expect(sizes.length).toBeGreaterThan(1)
    expect(Math.max(...sizes)).toBeLessThanOrEqual(50)
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(223)
  })

  it('a failed closures read throws its own error instead of quietly showing the store', async () => {
    await expect(loadShiftRollup(sbWithClosures({ errors: { detachment_closures: 'boom closures' } }), MCDO_CONFIG, { authAsOf: '2026-09-15' }))
      .rejects.toMatchObject({ message: 'boom closures' })
    // today never reads them, so the same failure is harmless there
    await expect(loadShiftRollup(sbWithClosures({ errors: { detachment_closures: 'boom closures' } }), MCDO_CONFIG)).resolves.toBeTruthy()
  })
})

describe('loadShiftRollup — as-of store cohort', () => {
  it('a closed store counts on a past date it was open; today’s lists are unchanged', async () => {
    const roll = await loadShiftRollup(sbWithClosed(), MCDO_CONFIG, { authAsOf: '2026-09-01' })
    expect(roll.auth.stores.map((s) => s.id)).toContain('t1')
    expect(roll.auth.stores.find((s) => s.id === 't1')!.closedOn).toBe('2026-09-14')
    expect(roll.auth.closedSince).toBe(1)
    expect(combinedTotal(roll)).toBe(24) // d1's 12h + t1's 12h
    expect(roll.perStore.map((p) => p.id)).toEqual(['d1'])
    expect(roll.rows.every((r) => r.detachmentId !== 't1')).toBe(true)
  })

  it('cohort pin: a terminated store (with a window and IDOF) is in neither perStore nor the rows behind distinctStores', async () => {
    const roll = await loadShiftRollup(sbWithClosed(), MCDO_CONFIG)
    expect(roll.perStore.map((p) => p.id)).not.toContain('t1')
    expect(roll.summary.distinctStores).toBeLessThanOrEqual(roll.perStore.length)
    const listed = new Set(roll.perStore.map((p) => p.id))
    expect(roll.rows.length).toBeGreaterThan(0)
    for (const r of roll.rows) expect(listed.has(r.detachmentId)).toBe(true)
  })

  it('a closed store is absent after its end_date', async () => {
    const roll = await loadShiftRollup(sbWithClosed(), MCDO_CONFIG, { authAsOf: '2026-09-20' })
    expect(roll.auth.stores.map((s) => s.id)).not.toContain('t1')
    expect(roll.auth.closedSince).toBe(0)
    expect(combinedTotal(roll)).toBe(12)
  })

  it('an undated closure is counted, not folded in', async () => {
    const roll = await loadShiftRollup(sbWithClosed([UNDATED]), MCDO_CONFIG, { authAsOf: '2026-09-01' })
    expect(roll.auth.undatedClosed).toBe(1)
    expect(roll.auth.stores.map((s) => s.id)).not.toContain('t2')
    expect(combinedTotal(roll)).toBe(12)
  })

  it('as of today equals today’s rollup', async () => {
    const roll = await loadShiftRollup(sbWithClosed(), MCDO_CONFIG, { authAsOf: '2026-10-05' })
    expect(roll.auth.authManHours).toEqual(roll.agg.authManHours)
    expect(roll.auth.idofPostsWeek).toEqual(roll.agg.idofPosts)
    expect(roll.auth.stores.length).toBe(roll.perStore.length)
    expect(roll.auth.closedSince).toBe(0)
  })

  it('a failed read throws the failing read\'s own error instead of degrading to fewer rows', async () => {
    // idof_entries / branch_guard_slots / detachment_supervisors page through selectAllInChunks, which re-throws the
    // supabase error as-is; detachments is wrapped with the client name. Each message pins WHICH read failed.
    for (const table of ['idof_entries', 'branch_guard_slots', 'detachment_supervisors']) {
      const sb = fakeSupabase({ detachments: [DET], idof_entries: [idof(1, '2020-01-01')] }, { [table]: `boom ${table}` })
      await expect(loadShiftRollup(sb, MCDO_CONFIG)).rejects.toMatchObject({ message: `boom ${table}` })
    }
    const sb = fakeSupabase({ detachments: [DET], idof_entries: [idof(1, '2020-01-01')] }, { detachments: 'boom detachments' })
    await expect(loadShiftRollup(sb, MCDO_CONFIG)).rejects.toThrow(/\[McDonald.*\] detachments read failed: boom detachments/)
  })

  it('pages the detachments read past PostgREST\'s 1,000-row cap, ordered by id as the final key', async () => {
    const all = Array.from({ length: 1200 }, (_, i) => ({ ...DET, id: `d${String(i).padStart(4, '0')}`, name: `McDo ${i}` }))
    const orders: string[] = []
    const client = {
      from: (table: string) => {
        let range: [number, number] | null = null
        const b: Record<string, unknown> = {}
        for (const m of ['select', 'eq', 'neq', 'in', 'limit', 'gte', 'lte', 'maybeSingle']) b[m] = () => b
        b.order = (col: string) => { if (table === 'detachments') orders.push(col); return b }
        b.range = (from: number, to: number) => { range = [from, to]; return b }
        b.then = (resolve: (v: { data: unknown[]; error: null }) => void) => {
          // like PostgREST: a page is the requested window, never more than 1,000 rows
          const rows = table === 'detachments' ? all : []
          resolve({ data: range ? rows.slice(range[0], Math.min(range[1], range[0] + 999) + 1) : rows.slice(0, 1000), error: null })
        }
        return b
      },
    }
    const roll = await loadShiftRollup(splitClients(client), MCDO_CONFIG)
    expect(roll.perStore).toHaveLength(1200)
    expect(new Set(roll.perStore.map((p) => p.id)).size).toBe(1200)
    expect(orders.slice(0, 3)).toEqual(['area', 'name', 'id']) // the caller's order first, the unique key last
  })
})

describe('loadShiftRollup — a sub-detachment’s stores use the main’s reliever ratio', () => {
  const parent = (over: Record<string, unknown> = {}) => ({ reliever_ratio: '4:1', status: 'operational', end_date: null, ...over })
  const sub = (parentRow: unknown) => ({ ...DET, id: 's1', name: 'McDo Sub', reliever_ratio: '6:1', parent_detachment_id: 'm1', parent: parentRow })
  const load = (parentRow: unknown) => loadShiftRollup(
    fakeSupabase({ detachments: [sub(parentRow)], idof_entries: [idof(4, '2020-01-01', 's1')] }), MCDO_CONFIG)

  it('selects the parent’s ratio, status and end date through the unambiguous FK-column embed', async () => {
    const selects: string[] = []
    const onFrom = (table: string, calls: [string, unknown[]][]) => {
      if (table === 'detachments') {
        const orig = calls.push.bind(calls)
        calls.push = (...c: [string, unknown[]][]) => { for (const x of c) if (x[0] === 'select') selects.push(String(x[1][0])); return orig(...c) }
      }
    }
    await loadShiftRollup(fakeSupabase({ detachments: [DET], idof_entries: [] }, {}, onFrom), MCDO_CONFIG)
    expect(selects[0]).toContain('parent_detachment_id')
    expect(selects[0]).toContain('parent:detachments!parent_detachment_id(reliever_ratio, status, end_date)')
  })

  it('a sub under a live main takes the main’s ratio (4:1, not its own 6:1)', async () => {
    const roll = await load(parent())
    expect(roll.perStore[0].relieverRatio).toBe('4:1')
    expect(roll.agg.relieverByRatio).toEqual([expect.objectContaining({ ratio: '4:1', stores: 1 })])
    // 4 guards ÷ 4 = 1 (fractional values are kept, no flooring here)
    expect(roll.agg.relieverTotal).toBe(1)
  })

  it('keeps fractional reliever values', async () => {
    const roll = await loadShiftRollup(
      fakeSupabase({ detachments: [sub(parent({ reliever_ratio: '5:1' }))], idof_entries: [idof(3, '2020-01-01', 's1')] }), MCDO_CONFIG)
    expect(roll.agg.relieverTotal).toBeCloseTo(0.6, 10)
  })

  it('a sub under a TERMINATED main is its own pool and keeps its own ratio', async () => {
    const roll = await load(parent({ status: 'terminated' }))
    expect(roll.perStore[0].relieverRatio).toBe('6:1')
  })

  it('a sub under a main whose end date has passed keeps its own ratio; today and later still pool', async () => {
    expect((await load(parent({ end_date: '2026-10-04' }))).perStore[0].relieverRatio).toBe('6:1')
    expect((await load(parent({ end_date: '2026-10-05' }))).perStore[0].relieverRatio).toBe('4:1')
    expect((await load(parent({ end_date: '2027-01-01' }))).perStore[0].relieverRatio).toBe('4:1')
  })

  it('a store with no parent keeps its own ratio', async () => {
    const roll = await load(null)
    expect(roll.perStore[0].relieverRatio).toBe('6:1')
  })
})

describe('loadShiftRollup — guard phones come from the gated RPC', () => {
  const slotTables = {
    detachments: [DET],
    idof_entries: [idof(1, '2020-01-01')],
    branch_guard_slots: [
      { detachment_id: 'd1', slot_number: 1, guard_name: null, employee_id: null },
      { detachment_id: 'd1', slot_number: 2, guard_name: 'Juan Cruz', employee_id: null },
    ],
  }
  const store = (roll: Awaited<ReturnType<typeof loadShiftRollup>>) => roll.perStore.find((p) => p.id === 'd1')!

  it('merges phones by (detachment_id, slot_number): a name-less slot is still filled, shown as (no name) with its number', async () => {
    const roll = await loadShiftRollup(
      fakeSupabase(slotTables, {}, undefined, { branch_guard_slot_phones: [{ detachment_id: 'd1', slot_number: 1, guard_phone: '09000000001' }] }),
      MCDO_CONFIG)
    expect(store(roll).slotsFilled).toBe(2)
    expect(roll.phonesUnavailable).toBe(false)
    expect(store(roll).guards).toEqual([
      { name: '(no name)', phone: '09000000001' },
      { name: 'Juan Cruz', phone: null },
    ])
  })

  it('a failed phone read degrades to null phones (the name-less slot stays, as a filled slot) instead of failing the rollup', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const roll = await loadShiftRollup(
      fakeSupabase(slotTables, {}, undefined, { branch_guard_slot_phones: { error: 'boom' } }), MCDO_CONFIG)
    expect(store(roll).guards).toEqual([{ name: '(no name)', phone: null }, { name: 'Juan Cruz', phone: null }])
    // Failure caught: every phone on the Stores page and its print blanks out with no hint that the read failed, so a missing number reads as "no phone on file".
    expect(roll.phonesUnavailable).toBe(true)
    expect(spy).toHaveBeenCalledWith('[guard-phones] phone read failed')
    spy.mockRestore()
  })
})
