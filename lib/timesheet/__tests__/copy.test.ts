// Copy for the sheet: what is pasted, and that hours reach the clipboard only for a checked store that still reads as the box showed it.
// Hours that are on the clipboard cannot be called back, so each test names the wrong paste it would let through.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  markCopied, openCopy, takeCopy,
} from '@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/write-actions'
import { copyLine, copyPrint, copyStore, linesOf, type LineState } from '../copy'
import { halfDates } from '../half-month'
import { storeState } from '../store-state'
import type { DutyIdof, Rec, SavedDay, StoreFacts, StoreRead } from '../types'

const ACTOR = '99999999-0000-4000-8000-000000000001'
const STORE = 'aaaaaaaa-0000-4000-8000-000000000001'
const G1 = 'bbbbbbbb-0000-4000-8000-000000000001'
const G2 = 'bbbbbbbb-0000-4000-8000-000000000002'
const HALF = '2026-12-01'
const DATES = halfDates(HALF)
const D = DATES[0]
const NOW = '2026-12-20T00:00:00+08:00'

const db = vi.hoisted(() => ({ rpc: vi.fn(), compare: false }))

vi.mock('@/lib/auth', () => ({ requireSaOrAdmin: async () => ({ userId: ACTOR }) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_name: unknown, handler: (user: { id: string }, ...args: unknown[]) => unknown) =>
    (...args: unknown[]) => handler({ id: ACTOR }, ...args),
}))
vi.mock('@/lib/audit-log', async (original) => ({ ...(await original<typeof import('@/lib/audit-log')>()), logAuditEvent: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: db.rpc,
    from: () => {
      const query = {
        select: () => query,
        eq: () => query,
        maybeSingle: async () => ({ data: db.compare ? { detachment_id: STORE } : null, error: null }),
      }
      return query
    },
  }),
}))

const WEEK = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
const ORDER = {
  post_type: 'permanent', request_type: 'increase', start_date: '2026-01-01', end_date: null, hours_per_day: 12,
  ...Object.fromEntries(WEEK.flatMap((d) => [[`${d}_ds_count`, 1], [`${d}_ns_count`, 0]])),
} as DutyIdof

const rec = (guard: string, date = D, hours = 12): Rec => ({
  guard_id: guard, work_date: date, status: 'present', hours_rendered: hours, hours_worked: hours, shift: 'DS',
  time_in: `${date}T07:00:00+08:00`, time_out: `${date}T19:00:00+08:00`, source: 'soundoff', edited: false,
})
const saved = (record: Rec, over: Partial<SavedDay> = {}): SavedDay => ({
  guard_id: record.guard_id, work_date: record.work_date, kind: 'worked', shift: record.shift, hours: record.hours_rendered, how: 'record',
  // Fewer hours than the post's 12 carry a reason, or the shift stays open and the store cannot read Checked.
  reason: record.hours_rendered === 12 ? null : 'left_early', known_by: null, note: null, needs: [], version: 1, saved_by: 'u1',
  saved_at: NOW, seen_record: record,
  seen_elsewhere: [], moved: false, elsewhere_changed: false, ...over,
})

/** A store served on the first day only, with one guard on its list and a record of `hours`. */
function read(guard = G1, hours = 12, facts: Partial<StoreFacts> = {}): StoreRead {
  return {
    detachment_id: STORE, level: 'sa', can_write: true, stamp: 'stamp-0001', names: { [guard]: 'Synthetic Guard' }, own_guard_ids: [],
    usual_shift: {}, offers: [], answers: {},
    facts: {
      detachment_id: STORE, half_start: HALF, half_end: '2026-12-15',
      store: {
        id: STORE, status: 'operational', start_date: null, ds_count: null, ns_count: null, duty_ds_start: null, duty_ds_end: null,
        duty_ns_start: null, duty_ns_end: null, shift_cutoff_time: '07:00', client_id: 'c1', dar_owns_hours_from: null,
      },
      idofs: [ORDER], served: [D], roster: [{ guard_id: guard, from_date: D, to_date: D, via: 'assigned' }], records: [rec(guard, D, hours)],
      elsewhere: [], relief: [], days: [], empty_posts: [], requests: [], period: null, silent: [], ...facts,
    },
  }
}

/** The same store right after a check of `days`. */
function checked(r: StoreRead, days = r.facts.records.map((x) => saved(x))): StoreRead {
  const facts = { ...r.facts, days }
  const period = {
    status: 'checked' as const, checked_by: 'u1', checked_at: NOW,
    checked_orders: storeState({ ...r, facts }, NOW).orders, checked_roster: facts.roster,
  }
  return { ...r, facts: { ...facts, period } }
}

const state = (r: StoreRead) => storeState(r, NOW)
const printOfStore = (r: StoreRead) => copyPrint(linesOf(state(r)), copyStore(state(r)))

describe('what is pasted', () => {
  it('keeps the three columns of the sheet per day, with x for a day off', () => {
    const line: LineState = {
      guardId: G1, dates: DATES.slice(0, 3),
      days: [
        { mark: 'count', hours: 12, shift: 'DS', by: 'record' },
        { mark: 'off', why: 'day_off', by: 'record', elsewhere: false },
        { mark: 'count', hours: 10, shift: 'DS', by: 'hand' },
      ],
    }
    expect(copyLine(line)).toBe('12\t\t\tx\t\t\t10\t\t')
  })

  it("does not move a guard's hours to the 1st when they started on the 8th", () => {
    const eighth = DATES[7]
    const r = read(G1, 12, {
      served: DATES, roster: [{ guard_id: G1, from_date: eighth, to_date: DATES[14], via: 'assigned' }], records: [rec(G1, eighth)],
    })
    expect(copyLine(linesOf(state(r))[0]).startsWith(`${'\t'.repeat(21)}12\t\t`)).toBe(true)
  })

  it('does not build the text of a store that reads Look again', () => {
    const late = checked(read())
    const moved = { ...late, facts: { ...late.facts, records: [rec(G1, D, 10)], days: [saved(rec(G1), { moved: true })] } }
    expect(state(moved).status).toBe('look_again')
    expect(() => copyStore(state(moved))).toThrow()
  })

  it('changes the print with the pasted hours or the guard, and with nothing else', () => {
    const first = printOfStore(checked(read()))
    expect(printOfStore(checked(read()))).toBe(first)
    // Keep on the same 12 after the record became 10: nothing changes in the sheet.
    const keptRead = read(G1, 10)
    expect(printOfStore(checked(keptRead, [saved(rec(G1, D, 10), { hours: 12, how: 'kept' })]))).toBe(first)
    expect(printOfStore(checked(read(G1, 10)))).not.toBe(first)
    expect(printOfStore(checked(read(G2)))).not.toBe(first)
  })
})

// ---------------------------------------------------------------------------------------------------------------------------------------
// The actions.

let now: StoreRead
const writes = () => db.rpc.mock.calls.filter(([fn]) => fn !== 'timesheet_read')

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ now: new Date(NOW), toFake: ['Date'] })
  db.compare = false
  now = checked(read(G1, 10))
  db.rpc.mockImplementation(async (fn: string) =>
    fn === 'timesheet_read' ? { data: [now], error: null } : { data: { status: 'ok' }, error: null })
})

async function opened() {
  const box = await openCopy(STORE, HALF)
  if (!('ok' in box)) throw new Error('the box did not open')
  return box.data
}
const NOTHING = 'This store changed since you opened this box. Nothing was copied. Close it and look again.'

describe('takeCopy', () => {
  it('hands out the text while the store reads as the box showed it', async () => {
    const box = await opened()
    expect(await takeCopy(STORE, HALF, null, box.print)).toEqual({ ok: true, data: { text: '10\t\t' + '\t\t\t'.repeat(14) } })
    expect(await takeCopy(STORE, HALF, G1, box.lines[0].print)).toHaveProperty('ok', true)
  })

  it('hands out nothing after a 10 was corrected between opening the box and the press', async () => {
    const box = await opened()
    now = checked(read(G1, 12))
    expect(await takeCopy(STORE, HALF, null, box.print)).toEqual({ error: NOTHING })
  })

  it('hands out nothing after the store was made a compare store', async () => {
    const box = await opened()
    db.compare = true
    expect(await takeCopy(STORE, HALF, null, box.print)).toEqual({ error: NOTHING })
  })
})

describe('markCopied', () => {
  it('does not mark a store that changed after a line was copied and was checked again', async () => {
    const box = await opened()
    now = checked(read(G1, 12))
    expect(await markCopied(STORE, HALF, box.print)).toHaveProperty('error', expect.stringMatching(/not marked as copied/))
    expect(writes()).toEqual([])
  })

  it('marks with the print of the box and the stamp of a fresh read', async () => {
    const box = await opened()
    expect(await markCopied(STORE, HALF, box.print)).toHaveProperty('ok', true)
    expect(writes()).toEqual([['timesheet_mark_copied', {
      p_actor: ACTOR, p_detachment: STORE, p_half_start: HALF, p_stamp: 'stamp-0001', p_print: box.print,
    }]])
  })
})
