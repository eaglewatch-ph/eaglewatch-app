import { describe, it, expect, vi } from 'vitest'
import { buildSoundoffPageData } from '../soundoff-page-data'

vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: async () => new Map() }))

// Required headcount per shift (CLAUDE.md invariant #3): once the store carries a PERMANENT IDOF (date-agnostic) the IDOF
// ledger is the source for BOTH shifts; the saved ds_count / ns_count columns (plus the live temporary delta) are the fallback for a store with no permanent IDOF. An NS-only
// IDOF store (McDo Roosevelt) must read DS 0 / 'na', not the stale static ds_count.

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const
const WED = '2026-10-07' // Sunday 2026-10-04 .. Saturday 2026-10-10

const idof = (over: { start_date: string; end_date: string | null; ds?: number; ns?: number; request_type?: string; post_type?: string }) => ({
  id: `idof-${over.start_date}-${over.end_date}`, detachment_id: 'd1', post_type: over.post_type ?? 'permanent',
  request_type: over.request_type ?? 'increase', start_date: over.start_date, end_date: over.end_date,
  ...Object.fromEntries(DAYS.flatMap((d) => [[`${d}_ds_count`, over.ds ?? 0], [`${d}_ns_count`, over.ns ?? 0]])),
  hours_per_day: 12, shift: 'day',
})
const det = (ds_count: number, ns_count: number, start_date: string | null = null) => ({
  id: 'd1', name: 'Store One', city: 'Iloilo', area: null, store_group: 1, status: 'operational', end_date: null, start_date,
  ds_count, ns_count, duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null, shift_cutoff_time: null,
})

function fake(d: ReturnType<typeof det>, idofs: ReturnType<typeof idof>[]) {
  const rows: Record<string, unknown[]> = { detachments: [d], idof_entries: idofs }
  const chain = (table: string): unknown => {
    const proxy: unknown = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === 'then') return (res: (v: unknown) => unknown) => res({ data: rows[table] ?? [], error: null })
        if (prop === 'single' && table === 'clients') return () => Promise.resolve({ data: { id: 'c1' }, error: null })
        return () => proxy
      },
      apply() { return proxy },
    })
    return proxy
  }
  return {
    from: (table: string) => chain(table),
    rpc: vi.fn(async (name: string) => name === 'load_store_groups'
      ? { data: { branches: [], names: [], relievers: [] }, error: null }
      : { data: [], error: null }),
  }
}

async function store(d: ReturnType<typeof det>, idofs: ReturnType<typeof idof>[], dateStr = WED) {
  const data = await buildSoundoffPageData({
    supabase: fake(d, idofs) as never, clientName: 'McDonalds', userId: 'u1', isAdmin: true, isSA: false, dateStr,
  })
  const found = data.saSections.flatMap((s) => s.groups.flatMap((g) => g.detachments)).find((x) => x.id === 'd1')
  if (!found) throw new Error('store not on the grid')
  return found
}

describe('buildSoundoffPageData — required count per shift', () => {
  it('an NS-only live IDOF is the source for both shifts: DS reads 0 / na even when static ds_count is 1', async () => {
    const s = await store(det(1, 0), [idof({ start_date: '2026-04-15', end_date: null, ns: 1 })])
    expect(s.dsCount).toBe(0)
    expect(s.dsStatus).toBe('na')
    expect(s.dsTimeRange).toBe('—')
    expect(s.nsCount).toBe(1)
    expect(s.dsRequired.drift).toBe(true)
    expect(s.dsRequired.base).toBe(0)
    expect(s.dsRequired.staticCount).toBe(1)
  })

  it('a static 0 on the shift the IDOF does not carry is not drift', async () => {
    const s = await store(det(0, 0), [idof({ start_date: '2026-04-15', end_date: null, ns: 1 })])
    expect(s.dsCount).toBe(0)
    expect(s.dsRequired.drift).toBe(false)
    expect(s.nsRequired.drift).toBe(false)
  })

  it('a DS-only live IDOF zeroes a stale static ns_count the same way', async () => {
    const s = await store(det(0, 2), [idof({ start_date: '2026-04-15', end_date: null, ds: 1 })])
    expect(s.nsCount).toBe(0)
    expect(s.nsStatus).toBe('na')
    expect(s.dsCount).toBe(1)
    expect(s.nsRequired.drift).toBe(true)
  })

  it('an IDOF that has not started yet on the viewed date reads 0 from the ledger, never the static counts', async () => {
    // Starts Thursday, so the store is on the grid on Wednesday but nothing is live yet: a stale static count must not resurrect.
    const s = await store(det(1, 1), [idof({ start_date: '2026-10-08', end_date: null, ns: 1 })])
    expect(s.dsCount).toBe(0)
    expect(s.dsStatus).toBe('na')
    expect(s.nsCount).toBe(0)
    expect(s.nsStatus).toBe('na')
  })

  it('an IDOF that ended before the viewed date reads 0 from the ledger, never the static counts', async () => {
    // Ended Tuesday, so it is live earlier in the week (store stays on the grid) but not on Wednesday.
    const s = await store(det(1, 1), [idof({ start_date: '2026-04-15', end_date: '2026-10-06', ns: 1 })])
    expect(s.dsCount).toBe(0)
    expect(s.dsStatus).toBe('na')
    expect(s.nsCount).toBe(0)
    expect(s.nsStatus).toBe('na')
  })

  it('a store with only a temporary augmentation uses the saved counts + the live augmentation (no permanent IDOF)', async () => {
    const s = await store(det(1, 1), [idof({ start_date: '2026-10-01', end_date: '2026-10-31', ds: 1, post_type: 'temporary' })])
    expect(s.dsCount).toBe(2)
    expect(s.dsRequired.base).toBe(1)
    expect(s.dsRequired.temp).toBe(1)
    expect(s.nsCount).toBe(1)
    expect(s.dsRequired.drift).toBe(false)
  })

  it('a temporary reduction on a store with no permanent IDOF subtracts from the saved count (clamped at 0)', async () => {
    // The saved count keeps the store on the grid every week; Wednesday carries a -2 (and Thursday a +1).
    const s = await store(det(1, 0), [
      idof({ start_date: '2026-10-08', end_date: '2026-10-08', ds: 1, post_type: 'temporary' }),
      idof({ start_date: WED, end_date: WED, ds: 2, post_type: 'temporary', request_type: 'decrease' }),
    ])
    expect(s.dsCount).toBe(0)
    expect(s.dsRequired.temp).toBe(-1)
  })

  // Catches (#2335 bug case 2): a one-day +1 putting a saved-count store on the grid only in the week that holds it.
  it('a saved-count store with a one-day +1 stays on the grid every week', async () => {
    const aug = [idof({ start_date: '2026-10-08', end_date: '2026-10-08', ds: 1, post_type: 'temporary' })]
    expect((await store(det(1, 0), aug, WED)).dsCount).toBe(1) // the viewed week
    expect((await store(det(1, 0), aug, '2026-10-14')).dsCount).toBe(1) // the following week
  })

  // Catches (#2335 bug case 1): a saved-2 store whose only IDOF row is a live temporary -1 hidden as idof_zero.
  it('saved ds=2 with only a live temporary -1 is on the grid requiring 1, not hidden as idof_zero', async () => {
    const s = await store(det(2, 0), [idof({ start_date: '2026-10-01', end_date: '2026-10-31', ds: 1, post_type: 'temporary', request_type: 'decrease' })])
    expect(s.dsCount).toBe(1)
  })

  // Catches (#2386): the grid's per-day figure reading the saved count before the store's start date (a false "No Sound-off").
  it('a saved-count store that starts Thursday is on the grid but requires 0 on Wednesday and its saved count from Thursday', async () => {
    const wed = await store(det(1, 0, '2026-10-08'), [], WED)
    expect(wed.dsCount).toBe(0)
    expect(wed.dsStatus).toBe('na')
    expect(wed.dsRequired.base).toBe(0)
    expect((await store(det(1, 0, '2026-10-08'), [], '2026-10-08')).dsCount).toBe(1)
  })

  it('a covering IDOF with a temporary line still adds it on top of the permanent base', async () => {
    const s = await store(det(1, 0), [
      idof({ start_date: '2026-04-15', end_date: null, ns: 1 }),
      idof({ start_date: '2026-10-01', end_date: '2026-10-31', ns: 1, post_type: 'temporary' }),
    ])
    expect(s.dsCount).toBe(0)
    expect(s.nsCount).toBe(2)
    expect(s.nsRequired.temp).toBe(1)
  })
})
