// openDay: who may open a day, and that no sound-off is looked up before that is settled. The sound-off lookups use the service role,
// so a store or a guard taken from the browser as is would show a viewer somebody else's photos and places. loadOneDay takes store ids
// from the browser too.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { loadOneDay, openDay } from '@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/actions'
import type { StoreRead } from '../types'

const ACTOR = '99999999-0000-4000-8000-000000000001'
const STORE = 'aaaaaaaa-0000-4000-8000-000000000001'
const GUARD = 'bbbbbbbb-0000-4000-8000-000000000001'
const OTHER_GUARD = 'bbbbbbbb-0000-4000-8000-000000000002'
const D = '2026-12-01'

const db = vi.hoisted(() => ({
  rpc: vi.fn(),
  soundoffRead: vi.fn(),
  anchorRows: vi.fn(async () => []),
  lateEnds: vi.fn(async () => []),
}))

vi.mock('@/lib/auth', () => ({ requireSaOrAdmin: async () => ({ userId: ACTOR }) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionView: async () => ({ ok: true }) }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_name: unknown, handler: (user: { id: string }, ...args: unknown[]) => unknown) =>
    (...args: unknown[]) => handler({ id: ACTOR }, ...args),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: db.rpc }) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      db.soundoffRead(table)
      const query = {
        select: () => query, eq: () => query, is: () => query, gte: () => query,
        lte: async () => ({ data: [], error: null }),
      }
      return query
    },
  }),
}))
vi.mock('@/lib/dmc/load-soundoff-anchor-rows', () => ({
  loadSoundoffAnchorRows: db.anchorRows,
  loadLateClosingEnds: db.lateEnds,
  loadShownLateEnds: async () => [],
}))

const read: StoreRead = {
  detachment_id: STORE, level: 'sa', can_write: true, stamp: 'stamp-0001', names: { [GUARD]: 'Alpha Guard' }, own_guard_ids: [],
  usual_shift: {}, offers: [], answers: {},
  facts: {
    detachment_id: STORE, half_start: D, half_end: '2026-12-15',
    store: {
      id: STORE, status: 'operational', start_date: null, ds_count: null, ns_count: null, duty_ds_start: null, duty_ds_end: null,
      duty_ns_start: null, duty_ns_end: null, shift_cutoff_time: '07:00', client_id: 'c1', dar_owns_hours_from: null,
    },
    idofs: [], served: [D], roster: [{ guard_id: GUARD, from_date: D, to_date: D, via: 'assigned' }], records: [], elsewhere: [],
    relief: [], days: [], empty_posts: [], requests: [], period: null, silent: [],
  },
}

/** What the database says about the actor at the store. */
function rights(level: string | null, coverDates: string[] = []) {
  db.rpc.mockImplementation(async (fn: string) => {
    if (fn === 'timesheet_level') return { data: level, error: null }
    if (fn === 'timesheet_cover_dates') return { data: coverDates, error: null }
    if (fn === 'timesheet_read') return { data: [read], error: null }
    if (fn === 'timesheet_history') return { data: [], error: null }
    throw new Error(`unexpected function ${fn}`)
  })
}

const noSoundoffRead = () => {
  expect(db.soundoffRead).not.toHaveBeenCalled()
  expect(db.anchorRows).not.toHaveBeenCalled()
  expect(db.lateEnds).not.toHaveBeenCalled()
}

beforeEach(() => vi.clearAllMocks())

describe('openDay', () => {
  it('does not open a date outside the cover for a covering SA, and reads no sound-off', async () => {
    rights(null, ['2026-12-08'])
    expect(await openDay(STORE, GUARD, D)).toEqual({ error: "You can't open this day." })
    noSoundoffRead()
  })

  it("does not open another store's guard through a store the SA may see", async () => {
    rights('sa')
    expect(await openDay(STORE, OTHER_GUARD, D)).toEqual({ error: "You can't open this day." })
    noSoundoffRead()

    expect(await openDay(STORE, GUARD, D)).toMatchObject({ ok: true })
    expect(db.anchorRows).toHaveBeenCalledWith([GUARD], expect.anything())
  })
})

describe('loadOneDay', () => {
  const NOT_MINE = 'aaaaaaaa-0000-4000-8000-000000000002'
  const listed = () =>
    db.rpc.mockImplementation(async (fn: string) => {
      if (fn === 'timesheet_stores') return { data: [{ id: STORE, served: true }], error: null }
      if (fn === 'timesheet_read') return { data: [read], error: null }
      throw new Error(`unexpected function ${fn}`)
    })
  const storesRead = () => db.rpc.mock.calls.filter(([fn]) => fn === 'timesheet_read').map(([, args]) => args.p_detachments)

  it("reads a store on the actor's list and never one that is not on it", async () => {
    listed()
    expect(await loadOneDay(D, D, [NOT_MINE])).toEqual({ ok: true, data: [] })
    expect(storesRead()).toEqual([])

    expect(await loadOneDay(D, D, [NOT_MINE, STORE])).toMatchObject({ ok: true, data: [{ id: STORE }] })
    expect(storesRead()).toEqual([[STORE]])
  })

  it.each<[string, unknown]>([
    ['nothing', undefined],
    ['an empty list', []],
    ['text that is not an id', [STORE, 'all']],
    ['more stores than a list holds', Array.from({ length: 501 }, () => STORE)],
  ])('reads nothing when it is asked for %s', async (_what, ids) => {
    listed()
    expect(await loadOneDay(D, D, ids as string[])).toEqual({ error: 'Reload the page and try again.' })
    expect(db.rpc).not.toHaveBeenCalled()
  })
})
