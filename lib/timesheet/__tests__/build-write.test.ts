// What a press on the timesheet writes: buildDays and buildCheck turn the browser's intent into the database's rows from a fresh read, and
// the write actions call the database with nothing the browser worked out. Each test names the mistake that would reach pay or another
// person's data.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  addGuard, answer, checkStores, removeGuard, saveDays, setEmptyPosts, takeBack, undoBatch,
} from '@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/write-actions'
import { buildCheck, buildDays, type DayIntent } from '../build-write'
import { halfDates } from '../half-month'
import { printOf, storeState } from '../store-state'
import type { DutyIdof, OpenRequest, Rec, SavedDay, StoreFacts, StoreRead } from '../types'
import { toView } from '../view'

const ACTOR = '99999999-0000-4000-8000-000000000001'
const STORE = 'aaaaaaaa-0000-4000-8000-000000000001'
const OTHER_STORE = 'aaaaaaaa-0000-4000-8000-000000000002'
const MERGED_STORE = 'aaaaaaaa-0000-4000-8000-000000000003'
const G1 = 'bbbbbbbb-0000-4000-8000-000000000001'
const G2 = 'bbbbbbbb-0000-4000-8000-000000000002'
const G3 = 'bbbbbbbb-0000-4000-8000-000000000003'
const BATCH = 'cccccccc-0000-4000-8000-000000000001'
const REQUEST = 'dddddddd-0000-4000-8000-000000000001'
const HALF = '2026-12-01'
const D = '2026-12-01'
const NOW = '2026-12-20T00:00:00+08:00'

const db = vi.hoisted(() => ({
  rpc: vi.fn(),
  audit: vi.fn(),
  tables: {} as Record<string, unknown[]>,
  /** Tables that answer with an error. */
  broken: [] as string[],
}))

vi.mock('@/lib/auth', () => ({ requireSaOrAdmin: async () => ({ userId: ACTOR }) }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionView: async () => ({ ok: true }),
  requireSectionEdit: async () => ({ ok: true }),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_name: unknown, handler: (user: { id: string }, ...args: unknown[]) => unknown) =>
    (...args: unknown[]) => handler({ id: ACTOR }, ...args),
}))
vi.mock('@/lib/audit-log', async (original) => ({ ...(await original<typeof import('@/lib/audit-log')>()), logAuditEvent: db.audit }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: db.rpc,
    from: (table: string) => {
      let rows = [...(db.tables[table] ?? [])] as Record<string, unknown>[]
      const reply = (data: unknown) => (db.broken.includes(table) ? { data: null, error: { code: '57014' } } : { data, error: null })
      const query = {
        select: () => query,
        order: () => query,
        eq: (column: string, value: unknown) => {
          rows = rows.filter((r) => !(column in r) || r[column] === value)
          return query
        },
        in: (column: string, values: unknown[]) => {
          rows = rows.filter((r) => !(column in r) || values.includes(r[column]))
          return query
        },
        limit: (count: number) => {
          rows = rows.slice(0, count)
          return query
        },
        range: async (from: number, to: number) => reply(rows.slice(from, to + 1)),
        maybeSingle: async () => reply(rows[0] ?? null),
        then: (done: (answer: ReturnType<typeof reply>) => unknown) => done(reply(rows)),
      }
      return query
    },
  }),
}))

const WEEK = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
/** One permanent order line: `ds` day guards of `hours` each, every day of the week. */
const idof = (ds: number, hours = 12): DutyIdof => ({
  post_type: 'permanent', request_type: 'increase', start_date: '2026-01-01', end_date: null, hours_per_day: hours,
  ...Object.fromEntries(WEEK.flatMap((d) => [[`${d}_ds_count`, ds], [`${d}_ns_count`, 0]])),
} as DutyIdof)
/** Two day posts of 22 hours: one of 12 and one of 10. */
const mixed = [idof(1, 12), idof(1, 10)]

const rec = (guard: string, hours = 12, over: Partial<Rec> = {}): Rec => ({
  guard_id: guard, work_date: D, status: 'present', hours_rendered: hours, hours_worked: hours, shift: 'DS',
  time_in: `${D}T07:00:00+08:00`, time_out: `${D}T19:30:00+08:00`, source: 'soundoff', edited: false, ...over,
})

const saved = (record: Rec, over: Partial<SavedDay> = {}): SavedDay => ({
  guard_id: record.guard_id, work_date: record.work_date, kind: 'worked', shift: record.shift, hours: record.hours_rendered, how: 'changed',
  reason: 'store_request', known_by: null, note: null, needs: [], version: 1, saved_by: 'u1', saved_at: NOW, seen_record: record,
  seen_elsewhere: [], moved: false, elsewhere_changed: false, ...over,
})

/** A store served on 1 December, with these guards on its list that day. */
function read(guards: string[], facts: Partial<StoreFacts> = {}, over: Partial<StoreRead> = {}): StoreRead {
  const id = over.detachment_id ?? STORE
  return {
    detachment_id: id, level: 'sa', can_write: true, stamp: 'stamp-0001', names: {}, own_guard_ids: [], usual_shift: {}, offers: [],
    answers: {}, ...over,
    facts: {
      detachment_id: id, half_start: HALF, half_end: '2026-12-15',
      store: {
        id, status: 'operational', start_date: null, ds_count: null, ns_count: null, duty_ds_start: null, duty_ds_end: null,
        duty_ns_start: null, duty_ns_end: null, shift_cutoff_time: '07:00', client_id: 'c1', dar_owns_hours_from: null,
      },
      idofs: [idof(1)], served: [D], roster: guards.map((guard_id) => ({ guard_id, from_date: D, to_date: D, via: 'assigned' })),
      records: [], elsewhere: [], relief: [], days: [], empty_posts: [], requests: [], period: null, silent: [], ...facts,
    },
  }
}

const dayOf = (r: StoreRead, guard: string) => {
  const view = toView(r, storeState(r, NOW))
  return view.lines.find((l) => l.guardId === guard)!.days[view.dates.indexOf(D)]
}
/** What the page sends back for a day it showed. */
const shown = (r: StoreRead, guard: string) => ({ version: dayOf(r, guard).version!, value: dayOf(r, guard).value! })
const press = (r: StoreRead, guard: string, over: Partial<DayIntent> = {}): DayIntent =>
  ({ guardId: guard, date: D, choice: 'keep', shown: shown(r, guard), ...over })
const build = (r: StoreRead, intent: DayIntent[]) => buildDays(storeState(r, NOW), r, intent)

function built(r: StoreRead, intent: DayIntent[]) {
  const result = build(r, intent)
  if ('error' in result) throw new Error(result.error)
  return result
}
const refusal = (r: StoreRead, intent: DayIntent[]) => {
  const result = build(r, intent)
  return 'error' in result ? result.error : null
}
const overs = (r: StoreRead, intent: DayIntent[]) => built(r, intent).days.map((d) => d.over_order)

describe('buildDays: hours above the order go to head office', () => {
  it('does not let a 12.5 kept on a 12-hour post count on its own', () => {
    const r = read([G1], { records: [rec(G1, 12.5)] })
    const out = built(r, [press(r, G1, { reason: 'store_request' })])
    expect(out.days).toMatchObject([{ kind: 'worked', hours: 12.5, how: 'kept', over_order: true }])
    expect(out.over).toEqual([{ work_date: D, shift: 'DS', guards: 1, hours: 12.5 }])
  })

  it('asks for a raise from 10 to 12 only when it takes the shift above 22 hours', () => {
    const within = read([G1, G2], { idofs: mixed, records: [rec(G1, 10), rec(G2, 10)] })
    expect(overs(within, [press(within, G1, { choice: 'hours', hours: 12 })])).toEqual([false])
    const above = read([G1, G2], { idofs: mixed, records: [rec(G1, 10), rec(G2, 12)] })
    expect(overs(above, [press(above, G1, { choice: 'hours', hours: 12, reason: 'store_request' })])).toEqual([true])
  })

  it('does not send a Keep on a clean 12 to head office, and the shift stays over', () => {
    const r = read([G1, G2], { idofs: mixed, records: [rec(G1), rec(G2)] })
    expect(overs(r, [press(r, G1)])).toEqual([false])
    expect(storeState(r, NOW).items.map((i) => i.kind)).toContain('shift_over')
  })

  it('does not send a guard who is lowered to head office because the shift is still over', () => {
    const r = read([G1, G2, G3], { idofs: [idof(2)], records: [rec(G1), rec(G2), rec(G3)] })
    expect(overs(r, [press(r, G1, { choice: 'hours', hours: 10, reason: 'left_early' })])).toEqual([false])
  })

  it('sees two raises that are above the limit only together, as one total', () => {
    const r = read([G1, G2], { idofs: mixed, records: [rec(G1, 10), rec(G2, 10)] })
    const raise = (g: string) => press(r, g, { choice: 'hours', hours: 12, reason: 'store_request' })
    const out = built(r, [raise(G1), raise(G2)])
    expect(out.days.map((d) => d.over_order)).toEqual([true, true])
    expect(out.over).toEqual([{ work_date: D, shift: 'DS', guards: 2, hours: 24 }])
  })

  it('does not ask office twice for an approved 12.5, and does ask for one nobody approved', () => {
    const record = rec(G1, 12.5)
    const approved: OpenRequest = {
      id: REQUEST, detachment_id: STORE, half_start: HALF, kind: 'over_order', guard_id: null, work_date: D, shift: 'DS',
      other_detachment_id: null, status: 'answered', with_days: false, reason: null, note: null, asked_by: 'u1', asked_at: NOW,
      answer: 'approve', answered_by: 'u2', answered_at: NOW, guards: 1, hours: 12.5,
    }
    const counted = read([G1], { records: [record], days: [saved(record)], requests: [approved] })
    expect(overs(counted, [press(counted, G1)])).toEqual([false])
    const not = read([G1], { records: [record], days: [saved(record)] })
    expect(overs(not, [press(not, G1)])).toEqual([true])
  })
})

describe('buildDays: what does not fit', () => {
  it('refuses 11.5 hours with no reason', () => {
    const r = read([G1], { records: [rec(G1, 11.5)] })
    expect(refusal(r, [press(r, G1, { choice: 'hours', hours: 11.5 })])).toMatch(/reason/)
  })

  it('refuses "Use the new one" on a record with no End', () => {
    const r = read([G1], { records: [rec(G1, 12, { time_out: null })] })
    expect(refusal(r, [press(r, G1, { choice: 'use_new' })])).toBe("The guard's record is not complete yet. Pick the hours.")
  })

  it('refuses a third guard filled on a full shift', () => {
    const r = read([G1, G2, G3], { idofs: [idof(2)], records: [rec(G1), rec(G2)] })
    const fill = press(r, G3, { choice: 'ordered', shift: 'DS', hours: 12, knownBy: 'visited' })
    expect(refusal(r, [fill])).toMatch(/Both posts are taken that day/)
    expect(refusal(r, [fill])).toMatch(/Send it to the head SA/)
    expect(refusal({ ...r, level: 'head_sa' }, [fill])).not.toMatch(/head SA/)
  })

  it('refuses an off day while the shift is short, and takes it when the shift is covered', () => {
    const short = read([G1, G2], { idofs: [idof(2)], records: [rec(G1)] })
    expect(refusal(short, [press(short, G2, { choice: 'off' })])).toMatch(/short/)
    const covered = read([G1, G2], { records: [rec(G1)] })
    expect(built(covered, [press(covered, G2, { choice: 'off' })]).days).toMatchObject([
      { guard_id: G2, kind: 'day_off', shift: null, hours: null, how: 'filled', expect_version: null },
    ])
  })

  it('takes an off day in the evening while the night post is not on duty yet', () => {
    const night = { ...idof(0), ...Object.fromEntries(WEEK.map((d) => [`${d}_ns_count`, 1])) } as DutyIdof
    const r = read([G1, G2], { idofs: [idof(1), night], records: [rec(G1)] })
    const state = storeState(r, `${D}T22:00:00+08:00`)
    const view = toView(r, state)
    const day = view.lines.find((l) => l.guardId === G2)!.days[view.dates.indexOf(D)]
    const off: DayIntent = { guardId: G2, date: D, choice: 'off', shown: { version: day.version!, value: day.value! } }
    expect(buildDays(state, r, [off])).toMatchObject({ days: [{ guard_id: G2, kind: 'day_off' }] })
  })

  it('refuses a rounded day whose relief report changed since the page showed it', () => {
    const at = (arrived: boolean) =>
      read([G1], { records: [rec(G1, 12.5)], relief: [{ guard_id: G1, work_date: D, arrived, reason: null }] })
    expect(refusal(at(false), [press(at(true), G1, { choice: 'ordered' })])).toMatch(/changed since you opened it/)
  })

  it('refuses a day that no longer says what the page showed, and says the new value', () => {
    const before = read([G1], { records: [rec(G1, 12)] })
    const now = read([G1], { records: [rec(G1, 10)] })
    expect(refusal(now, [press(before, G1)])).toBe('This day changed since you opened it. It now says 10.')
  })
})

describe('buildDays: hours with nothing behind them say how the guard is known to have worked', () => {
  it('asks when a saved day off is changed into hours', () => {
    const off = saved(rec(G2), { kind: 'day_off', shift: null, hours: null, how: 'filled', reason: null, seen_record: null })
    const r = read([G1, G2], { idofs: [idof(2)], records: [rec(G1)], days: [off] })
    const change = press(r, G2, { choice: 'ordered', shift: 'DS', hours: 12 })
    expect(refusal(r, [change])).toBe('Say how you know this guard worked.')
    expect(built(r, [{ ...change, knownBy: 'visited' }]).days).toMatchObject([{ how: 'changed', known_by: 'visited' }])
  })

  it('does not wipe how it was known when the hours of a filled day are changed', () => {
    const filled = saved(rec(G1), { how: 'filled', reason: null, known_by: 'other', note: 'Synthetic call log', seen_record: null })
    const r = read([G1], { days: [filled] })
    expect(built(r, [press(r, G1, { choice: 'hours', hours: 11, reason: 'left_early' })]).days).toMatchObject([
      { hours: 11, how: 'changed', known_by: 'other', note: 'Synthetic call log' },
    ])
  })
})

describe('buildCheck', () => {
  const emptyPost = {
    work_date: D, shift: 'DS' as const, posts: 1, reason: 'no_reliever' as const, note: null, saved_by: 'u1', saved_at: NOW, version: 1,
  }

  it.each([
    ['an unaccepted 12.5', rec(G1, 12.5)],
    ['an End-only record that says 12', rec(G1, 12, { time_in: null })],
  ])('does not check a store with %s, although the shift sum alone is within the order', (_name, record) => {
    const r = read([G1], { idofs: [idof(2)], records: [record], empty_posts: [emptyPost] })
    expect(buildCheck(storeState(r, NOW), r)).toHaveProperty('error')
  })
})

// ---------------------------------------------------------------------------------------------------------------------------------------
// The actions.

let reads: Record<string, StoreRead> = {}
let replies: { data: unknown; error: unknown }[] = []

const writes = () => db.rpc.mock.calls.filter(([fn]) => fn !== 'timesheet_read')
const ok = (more: Record<string, unknown> = {}) => ({ data: { status: 'ok', ...more }, error: null })

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ now: new Date(NOW), toFake: ['Date'] })
  reads = { [STORE]: read([G1], { records: [rec(G1, 10)] }) }
  replies = []
  db.tables = {}
  db.broken = []
  db.rpc.mockImplementation(async (fn: string, args: { p_detachments?: string[] }) => {
    if (fn === 'timesheet_read') return { data: args.p_detachments!.flatMap((id) => reads[id] ?? []), error: null }
    return replies.shift() ?? ok({ saved: 1, waiting: 0, batch: BATCH })
  })
})

const save = (intent: DayIntent[]) => saveDays(STORE, HALF, BATCH, intent)
const keep = (more: Record<string, unknown> = {}) => press(reads[STORE], G1, { reason: 'left_early', ...more })

// The database's history as the actions read it back. A save's line holds the whole day row, with the person's note.
const OTHER_BATCH = 'cccccccc-0000-4000-8000-000000000002'
const saveLine = (more: Record<string, unknown> = {}) => ({
  action: 'save', batch_id: BATCH, guard_id: G1, work_date: D, how: 'kept', reason: 'left_early', new: { note: 'Synthetic note about the guard' },
  ...more,
})
const undoLine = (more: Record<string, unknown> = {}) => ({
  action: 'undo', batch_id: 'eeeeeeee-0000-4000-8000-000000000001', 'old->>batch_id': BATCH, guard_id: G1, work_date: D, detachment_id: STORE,
  half_start: HALF, ...more,
})
const removeLine = (more: Record<string, unknown> = {}) => ({
  action: 'remove_guard', guard_id: G2, 'old->>id': REQUEST, detachment_id: MERGED_STORE, from: D, to: '2026-12-20', ...more,
})
const logged = () => db.audit.mock.calls[0][0]
/** The press's history lines appear when the database takes the send: they are not there to be read before it. */
const lands = (lines: unknown[]) => {
  const answered = db.rpc.getMockImplementation()!
  db.rpc.mockImplementation(async (fn: string, args: { p_detachments?: string[] }) => {
    if (fn === 'timesheet_save_days') db.tables = { timesheet_log: lines }
    return answered(fn, args)
  })
}

describe('saveDays', () => {
  it('reads once more when the store changed during the press', async () => {
    replies = [{ data: { status: 'changed' }, error: null }]
    expect(await save([keep()])).toMatchObject({ ok: true, data: { saved: 1 } })
    expect(writes()).toHaveLength(2)
  })

  it('says so after a second change, and does not try a third time', async () => {
    replies = [{ data: { status: 'changed' }, error: null }, { data: { status: 'changed' }, error: null }]
    expect(await save([keep()])).toEqual({
      error: 'Somebody changed this store while you were working. Look at it again, then save.',
    })
    expect(writes()).toHaveLength(2)
  })

  it('takes the actor, the rows and the stamp from the server, never from the payload', async () => {
    await save([keep({ actorId: 'someone-else', p_actor: 'someone-else', how: 'record', over_order: true })])
    const [, args] = writes()[0]
    expect(args).toMatchObject({ p_actor: ACTOR, p_stamp: 'stamp-0001', p_batch: BATCH })
    expect(args.p_days).toEqual([expect.objectContaining({ how: 'kept', over_order: false })])
    expect(JSON.stringify(args)).not.toContain('someone-else')
  })

  it('answers a retry of a saved press with its first answer', async () => {
    const first = keep()
    // The press landed: the day now reads as saved, which is no longer what the page showed.
    reads = { [STORE]: read([G1], { records: [rec(G1, 10)], days: [saved(rec(G1, 10))] }) }
    replies = [ok({ saved: 1, waiting: 0, batch: BATCH })]
    expect(await save([first])).toMatchObject({ ok: true, data: { saved: 1, batch: BATCH } })
    // Asked with a stamp that matches nothing, so a batch id that was never used writes nothing.
    expect(writes().map(([, args]) => args.p_stamp)).toEqual([''])
  })

  it('keeps the note out of the audit metadata', async () => {
    db.tables = { timesheet_log: [saveLine()] }
    await save([keep({ note: 'Synthetic note about the guard' })])
    expect(writes()[0][1].p_days[0].note).toBe('Synthetic note about the guard')
    expect(db.audit).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(db.audit.mock.calls)).not.toContain('Synthetic note')
  })
})

describe('the audit entries say what the database wrote', () => {
  // Catches: a retry is logged with the days the browser sent the second time, which were never written.
  it('logs the days of the history when a used batch id comes with another list', async () => {
    db.tables = { timesheet_log: [saveLine(), saveLine({ batch_id: OTHER_BATCH, guard_id: G3 })] }
    replies = [ok({ saved: 1, waiting: 0, batch: BATCH, repeat: true })]
    await save([{ ...keep(), guardId: G2, date: '2026-12-02' }])
    expect(logged().metadata).toEqual({
      half_start: HALF, batch_id: BATCH, saved: 1, waiting: 0, repeat: true,
      days: [{ guard_id: G1, work_date: D, how: 'kept', reason: 'left_early' }],
    })
  })

  // Catches: a press the database had already taken is logged as a second fresh save. With the same days twice at once, both read an empty
  // history and only the database's answer tells them apart.
  it.each([
    ['another valid day', G2],
    ['the same day, while the first press was still on its way', G1],
  ])('marks a used batch id sent with %s, when the database says repeat', async (_name, guard) => {
    reads = { [STORE]: read([G1, G2], { idofs: [idof(2)], records: [rec(G1, 10), rec(G2, 10)] }) }
    replies = [ok({ saved: 1, waiting: 0, batch: BATCH, repeat: true })]
    lands([saveLine()])
    await save([press(reads[STORE], guard, { reason: 'left_early' })])
    // The ordinary send, with the store's own stamp.
    expect(writes().map(([, args]) => args.p_stamp)).toEqual(['stamp-0001'])
    expect(logged().metadata).toEqual({
      half_start: HALF, batch_id: BATCH, saved: 1, waiting: 0, repeat: true,
      days: [{ guard_id: G1, work_date: D, how: 'kept', reason: 'left_early' }],
    })
  })

  // Catches: an ordinary save is logged as a retry.
  it('logs a first save without repeat', async () => {
    lands([saveLine()])
    await save([keep()])
    expect(logged().metadata).toEqual({
      half_start: HALF, batch_id: BATCH, saved: 1, waiting: 0, days: [{ guard_id: G1, work_date: D, how: 'kept', reason: 'left_early' }],
    })
  })

  // Catches: an undo is logged under whatever store the browser named, or the one the days were saved at before a store merge.
  it('logs an undo under the store and half month of its own history line', async () => {
    db.tables = {
      timesheet_log: [
        saveLine({ detachment_id: OTHER_STORE }),
        undoLine({ 'old->>batch_id': OTHER_BATCH, detachment_id: OTHER_STORE }),
        undoLine(),
      ],
    }
    replies = [ok({ undone: 1 })]
    await undoBatch(OTHER_STORE, '2026-12-16', BATCH)
    expect(logged()).toMatchObject({ resourceId: STORE })
    expect(logged().metadata).toEqual({ half_start: HALF, batch_id: BATCH, days: [{ guard_id: G1, work_date: D }] })
  })

  // Catches: a take-off is logged under the browser's store, or with the store and dates the row had before a merge or a longer stay landed.
  it("logs a take-off with the store and dates of the database's own line", async () => {
    const row = { id: REQUEST, detachment_id: STORE, guard_id: G2, from_date: D, to_date: '2026-12-15' }
    db.tables = {
      timesheet_guards: [{ ...row, id: OTHER_BATCH, guard_id: G3 }, row],
      timesheet_log: [removeLine({ 'old->>id': OTHER_BATCH, detachment_id: OTHER_STORE }), removeLine()],
    }
    replies = [ok()]
    await removeGuard(OTHER_STORE, HALF, REQUEST)
    expect(logged()).toMatchObject({ resourceId: MERGED_STORE })
    expect(logged().metadata).toEqual({ added_id: REQUEST, guard_id: G2, from: D, to: '2026-12-20', change: 'remove' })
  })

  // Catches: the database takes an upper-case id, its history holds the lower-case one, and the entry loses its store and days.
  it('finds the history of an upper-case id in an undo and in a take-off', async () => {
    db.tables = { timesheet_log: [saveLine(), undoLine()] }
    replies = [ok({ undone: 1 })]
    await undoBatch(OTHER_STORE, HALF, BATCH.toUpperCase())
    expect(logged()).toMatchObject({ resourceId: STORE })
    expect(logged().metadata).toEqual({ half_start: HALF, batch_id: BATCH, days: [{ guard_id: G1, work_date: D }] })

    db.audit.mockClear()
    db.tables = { timesheet_guards: [{ id: REQUEST, guard_id: G2 }], timesheet_log: [removeLine()] }
    replies = [ok()]
    await removeGuard(OTHER_STORE, HALF, REQUEST.toUpperCase())
    expect(logged()).toMatchObject({ resourceId: MERGED_STORE })
    expect(logged().metadata).toEqual({ added_id: REQUEST, guard_id: G2, from: D, to: '2026-12-20', change: 'remove' })
  })

  // Catches: a failed history read turns a done undo into an error, or the entry falls back to the browser's store.
  it('keeps a done undo ok and names no store when the history does not load', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    db.broken = ['timesheet_log']
    replies = [ok({ undone: 1 })]
    expect(await undoBatch(OTHER_STORE, HALF, BATCH)).toMatchObject({ ok: true, data: { undone: 1 } })
    expect(writes()).toHaveLength(1)
    expect(logged().resourceId).toBeUndefined()
    expect(logged().metadata).toEqual({ batch_id: BATCH })
    said.mockRestore()
  })
})

describe('checkStores', () => {
  it('does not check a store where a 10 became a clean 12 since the box opened', async () => {
    const boxOpened = printOf(storeState(reads[STORE], NOW))
    reads = { [STORE]: read([G1], { records: [rec(G1, 12)] }) }
    const result = await checkStores([{ id: STORE, print: boxOpened }], HALF)
    expect(result).toMatchObject({ ok: true, data: { results: [{ id: STORE, error: expect.stringMatching(/changed while you were looking/) }] } })
    expect(writes()).toEqual([])

    await checkStores([{ id: STORE, print: printOf(storeState(reads[STORE], NOW)) }], HALF)
    expect(writes()).toEqual([['timesheet_check_store', expect.objectContaining({
      p_days: [{ guard_id: G1, work_date: D, kind: 'worked', shift: 'DS', hours: 12, how: 'record' }],
    })]])
  })
})

const twoStores = (over: Partial<OpenRequest> = {}): OpenRequest => ({
  id: REQUEST, detachment_id: STORE, half_start: HALF, kind: 'two_stores', guard_id: G1, work_date: D, shift: null,
  other_detachment_id: OTHER_STORE, status: 'open', with_days: false, reason: null, note: null, asked_by: 'u1', asked_at: NOW,
  answer: null, answered_by: null, answered_at: null, guards: null, hours: null, ...over,
})
const atOther = { guard_id: G1, work_date: D, kind: 'worked' as const, from: 'record' as const, hours: 10, detachment_id: OTHER_STORE, client_has_page: true }

describe('answer', () => {
  const here = () => read([G1], { elsewhere: [atOther], requests: [twoStores()] }, { level: 'head_sa' })
  const there = (hours: number) =>
    read([G1], { records: [rec(G1, hours)], requests: [twoStores()] }, { detachment_id: OTHER_STORE, level: 'head_sa' })

  it("writes nothing when the other store's day changed since it was shown", async () => {
    reads = { [STORE]: here(), [OTHER_STORE]: there(12) }
    const shownBoth = { [STORE]: shown(here(), G1), [OTHER_STORE]: shown(there(10), G1) }
    const result = await answer(REQUEST, { detachmentId: STORE, halfStart: HALF, answer: 'there', shown: shownBoth })
    expect(result).toHaveProperty('error', expect.stringMatching(/changed since you opened it/))
    expect(writes()).toEqual([])
  })
})

describe('takeBack', () => {
  it('takes a two-store question back when the other store is hidden, and asks for no stamp', async () => {
    reads = {}
    replies = [ok()]
    expect(await takeBack(REQUEST)).toEqual({ ok: true, data: null })
    expect(db.rpc.mock.calls).toEqual([['timesheet_take_back', { p_actor: ACTOR, p_request: REQUEST }]])
  })
})

describe('setEmptyPosts', () => {
  const savedAt = '2026-12-03T08:00:00+00:00'
  const empty = { work_date: D, shift: 'DS' as const, posts: 1, reason: 'no_reliever' as const, note: null, saved_by: 'u1', saved_at: savedAt, version: 1 }
  const send = (shownEmpty: string | null) =>
    setEmptyPosts(STORE, HALF, { date: D, shift: 'DS', posts: 1, reason: 'store_closed', shown: { guards: 1, hours: 12 }, shownEmpty })

  it.each([
    ['none was shown', null],
    ['an earlier one was shown, removed and written again since', '2026-12-02T08:00:00+00:00'],
  ])("does not overwrite another person's answer: %s", async (_name, shownEmpty) => {
    reads = { [STORE]: read([G1], { idofs: [idof(2)], records: [rec(G1)], empty_posts: [empty] }) }
    expect(await send(shownEmpty)).toEqual({ error: 'This shift changed while you were looking. Look at it again.' })
    expect(writes()).toEqual([])
  })

  it('writes over the answer the page showed', async () => {
    reads = { [STORE]: read([G1], { idofs: [idof(2)], records: [rec(G1)], empty_posts: [empty] }) }
    expect(await send(savedAt)).toMatchObject({ ok: true })
    expect(writes().map(([fn]) => fn)).toEqual(['timesheet_set_empty_posts'])
  })
})

describe('addGuard', () => {
  const half = halfDates(HALF)
  const leave = (from: string, to: string) => {
    db.tables = {
      detachments: [{ id: STORE, client_id: 'c1' }],
      employees: [{
        id: G2, full_name: 'Synthetic Guard On Leave', guard_code: 'T-002', status: 'on_vacation_leave', detachment_id: STORE,
        is_placeholder: false,
      }],
      guard_movement_reports: [{ guard_id: G2, effective_date: from, expected_return: to, reviewed_at: NOW }],
    }
  }
  const add = () => addGuard(STORE, HALF, { guardId: G2, from: half[0], to: half[14] })

  it('refuses a guard who is on leave for the whole half month, with no name and no call to the database', async () => {
    leave('2026-11-20', '2026-12-31')
    const result = await add()
    expect(result).toHaveProperty('error', 'That guard cannot be added to this store.')
    expect(JSON.stringify(result)).not.toContain('Synthetic Guard')
    expect(writes()).toEqual([])
  })

  it('adds a guard who is on leave for part of it', async () => {
    leave('2026-12-05', '2026-12-08')
    replies = [ok({ id: REQUEST })]
    expect(await add()).toMatchObject({ ok: true, data: { id: REQUEST } })
    expect(writes()).toEqual([['timesheet_add_guard', { p_actor: ACTOR, p_detachment: STORE, p_guard: G2, p_from: half[0], p_to: half[14] }]])
  })
})
