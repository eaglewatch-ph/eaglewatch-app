import { describe, expect, it } from 'vitest'
import { storeState } from '../store-state'
import type { DutyIdof, Elsewhere, OpenRequest, Rec, RosterSpan, SavedDay, StoreFacts, StoreRead } from '../types'
import { toDayDetail, toView } from '../view'

const NOW = '2026-12-20T00:00:00+08:00'
const D = '2026-12-01'

const WEEK = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
/** One permanent order line: one day guard of 12 hours, every day. */
const ORDER = {
  post_type: 'permanent', request_type: 'increase', start_date: '2026-01-01', end_date: null, hours_per_day: 12,
  ...Object.fromEntries(WEEK.flatMap((d) => [[`${d}_ds_count`, 1], [`${d}_ns_count`, 0]])),
} as DutyIdof

const rec = (guard: string, date = D): Rec => ({
  guard_id: guard, work_date: date, status: 'present', hours_rendered: 12, hours_worked: 12, shift: 'DS',
  time_in: `${date}T07:00:00+08:00`, time_out: `${date}T19:00:00+08:00`, source: 'soundoff', edited: false,
})

const span = (guard_id: string, from_date: string, to_date: string): RosterSpan => ({ guard_id, from_date, to_date, via: 'assigned' })

function read(facts: Partial<StoreFacts>, over: Partial<StoreRead> = {}): StoreRead {
  return {
    detachment_id: 's1', level: 'sa', can_write: true, stamp: 'stamp-0001', names: {}, own_guard_ids: [], usual_shift: {}, offers: [],
    answers: {}, ...over,
    facts: {
      detachment_id: 's1', half_start: D, half_end: '2026-12-15',
      store: {
        id: 's1', status: 'operational', start_date: null, ds_count: null, ns_count: null, duty_ds_start: null, duty_ds_end: null,
        duty_ns_start: null, duty_ns_end: null, shift_cutoff_time: '07:00', client_id: 'c1', dar_owns_hours_from: null,
      },
      idofs: [ORDER], served: [D], roster: [], records: [], elsewhere: [], relief: [], days: [], empty_posts: [], requests: [],
      period: null, silent: [], ...facts,
    },
  }
}

const view = (r: StoreRead) => toView(r, storeState(r, NOW))

describe('toView: what reaches the browser', () => {
  it('does not show a covering SA a guard who was at the store only before the cover, or the store\'s state', () => {
    const cover = read(
      {
        served: ['2026-12-08', '2026-12-09'],
        roster: [span('g-before', D, '2026-12-03'), span('g-now', '2026-12-08', '2026-12-09')],
        records: [rec('g-now', '2026-12-08')],
        period: { status: 'checked', checked_by: 'u-checker', checked_at: NOW },
      },
      {
        level: 'cover', can_write: false, stamp: null, names: { 'g-before': 'Earlier Guard', 'g-now': 'Cover Guard' },
        own_guard_ids: ['g-before'], usual_shift: { 'g-before': 'DS' }, offers: [{ guard_id: 'g-before', name: 'Earlier Guard', slot: 1 }],
      },
    )
    const seen = view(cover)
    const json = JSON.stringify(seen)
    expect(json).not.toContain('g-before')
    expect(json).not.toContain('Earlier Guard')
    expect(seen.dates).toEqual(['2026-12-08', '2026-12-09'])
    expect(seen.lines.map((l) => [l.guardId, l.days.length])).toEqual([['g-now', 2]])
    for (const key of ['status', 'items', 'shifts', 'counts', 'print']) expect(seen).not.toHaveProperty(key)
  })

  it('does not pass on the id, name or hours of another store', () => {
    const other = {
      guard_id: 'g1', work_date: D, kind: 'worked', from: 'record', hours: 11.25, detachment_id: 'store-hidden', client_has_page: true,
      store_name: 'Hidden Branch',
    } as Elsewhere
    const day: SavedDay = {
      guard_id: 'g1', work_date: D, kind: 'worked', shift: 'DS', hours: 12, how: 'record', reason: null, known_by: null, note: null,
      needs: [], version: 1, saved_by: 'u1', saved_at: NOW, seen_record: rec('g1'), seen_elsewhere: [other], moved: true,
      elsewhere_changed: true,
    }
    const request: OpenRequest = {
      id: 'q1', detachment_id: 's1', half_start: D, kind: 'two_stores', guard_id: 'g1', work_date: D, shift: null,
      other_detachment_id: 'store-hidden', status: 'open', with_days: false, reason: null, note: null, asked_by: 'u1', asked_at: NOW,
      answer: null, answered_by: null, answered_at: null, guards: null, hours: null,
    }
    const held = read(
      { roster: [span('g1', D, D)], records: [rec('g1')], elsewhere: [other], days: [day], requests: [request] },
      { names: { g1: 'Guard One' }, answers: { q1: { may: false, by: 'head_sa', take_back: true } } },
    )
    // The opened day too: no name is looked up for a store here, and who saved the day is a name or nothing, never the user id.
    const opened = toDayDetail(held, storeState(held, NOW), 'g1', D, { stores: {}, setBy: 'Person Who Saved' })
    expect(opened.set?.by).toBe('Person Who Saved')
    const json = JSON.stringify([view(held), opened])
    expect(json).toContain('q1')
    expect(json).not.toContain('store-hidden')
    expect(json).not.toContain('Hidden Branch')
    expect(json).not.toContain('11.25')
    expect(json).not.toContain('"u1"')
  })

  it('does not pass on an order row, what a check kept or the stamp', () => {
    const order = { ...ORDER, attachment_url: 'orders/letter-0001.pdf', remarks: 'Client letter text' } as DutyIdof
    const json = JSON.stringify(view(read(
      {
        idofs: [order], roster: [span('g1', D, D)], records: [rec('g1')],
        period: {
          status: 'checked', checked_by: 'u1', checked_at: NOW, checked_orders: { [D]: { ds: { n: 1, h: 12 }, ns: { n: 0, h: 0 } } },
          checked_roster: [span('g-kept', D, D)], no_order: { ds: null, ns: null }, no_order_reason: 'Reason kept on file',
        },
      },
      { names: { g1: 'Guard One' } },
    )))
    for (const secret of ['orders/letter-0001.pdf', 'Client letter text', 'stamp-0001', 'g-kept', 'Reason kept on file', 'checked_orders']) {
      expect(json).not.toContain(secret)
    }
  })
})
