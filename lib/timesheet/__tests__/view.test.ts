import { describe, expect, it } from 'vitest'
import { storeState } from '../store-state'
import type { DutyIdof, Elsewhere, OpenRequest, Rec, RosterSpan, SavedDay, StoreFacts, StoreRead } from '../types'
import { toDayDetail, toOneDay, toView } from '../view'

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

describe('toOneDay: what of one date reaches the browser', () => {
  const NEXT = '2026-12-02'
  const asked = (id: string, over: Partial<OpenRequest> = {}): OpenRequest => ({
    id, detachment_id: 's1', half_start: D, kind: 'over_order', guard_id: null, work_date: D, shift: 'DS', other_detachment_id: null,
    status: 'open', with_days: false, reason: null, note: `note of ${id}`, asked_by: 'u1', asked_at: NOW, answer: null,
    answered_by: null, answered_at: null, guards: null, hours: null, ...over,
  })

  it('does not send the half month, another date or a guard\'s request with one date', () => {
    const r = read(
      {
        served: [D, NEXT], roster: [span('g1', D, NEXT), span('g-later', NEXT, NEXT)], records: [rec('g1')],
        requests: [asked('q-shift'), asked('q-guard', { guard_id: 'g1', kind: 'sent_up' }), asked('q-next', { work_date: NEXT })],
      },
      {
        names: { g1: 'Guard One', 'g-later': 'Later Guard' }, usual_shift: { g1: 'DS' }, offers: [{ guard_id: 'g1', name: 'Guard One', slot: 1 }],
        answers: { 'q-shift': { may: true, by: 'office', take_back: false } },
      },
    )
    const day = toOneDay(view(r), D)!
    expect(Object.keys(day).sort()).toEqual(['date', 'id', 'items', 'level', 'lines', 'names', 'requests', 'shifts'])
    expect(day.lines.map((l) => [l.guardId, l.day.mark])).toEqual([['g1', 'waiting']])
    expect(day.names).toEqual({ g1: 'Guard One' })
    expect(day).toMatchObject({ requests: [{ guardId: null, date: D, shift: 'DS', by: 'office' }] })
    if (day.level === 'cover') throw new Error('a full view is expected')
    expect(day.requests).toHaveLength(1)
    expect([...day.shifts, ...day.items].map((x) => x.date)).toEqual([D])
    const json = JSON.stringify(day)
    for (const other of [NEXT, 'g-later', 'note of']) expect(json).not.toContain(other)
  })

  it('gives a covering SA no shift, item or request, and nothing of a date not covered', () => {
    const r = read(
      { served: [D], roster: [span('g1', D, D)], requests: [asked('q-shift')] },
      { level: 'cover', can_write: false, stamp: null, names: { g1: 'Guard One' } },
    )
    expect(Object.keys(toOneDay(view(r), D)!).sort()).toEqual(['date', 'id', 'level', 'lines', 'names'])
    expect(toOneDay(view(r), NEXT)).toBeNull()
  })
})

describe('toView: what the settle and copy screens need', () => {
  const day = (over: Partial<SavedDay> = {}): SavedDay => ({
    guard_id: 'g1', work_date: D, kind: 'worked', shift: 'DS', hours: 10, how: 'changed', reason: 'left_early', known_by: null, note: null,
    needs: [], version: 3, saved_by: 'u1', saved_at: NOW, seen_record: rec('g1'), seen_elsewhere: [], moved: false,
    elsewhere_changed: false, ...over,
  })
  const ask = (over: Partial<OpenRequest> = {}): OpenRequest => ({
    id: 'q1', detachment_id: 's1', half_start: D, kind: 'two_stores', guard_id: 'g1', work_date: D, shift: null,
    other_detachment_id: 's2', status: 'open', with_days: false, reason: null, note: null, asked_by: 'u1', asked_at: NOW,
    answer: null, answered_by: null, answered_at: null, guards: null, hours: null, ...over,
  })
  const claim: Elsewhere = { guard_id: 'g1', work_date: D, kind: 'worked', from: 'record', hours: 10, detachment_id: 's2', client_has_page: true }
  const full = (r: StoreRead, names = {}) => {
    const seen = toView(r, storeState(r, NOW), names)
    if (seen.level === 'cover') throw new Error('a full view is expected')
    return seen
  }

  it('gives a covering SA no version, name, question, difference or compare switch', () => {
    const r = read(
      {
        roster: [span('g1', D, D)], records: [rec('g1')], days: [day()],
        period: { status: 'checked', checked_by: 'u1', checked_at: NOW, copied_by: 'u1', copied_at: NOW },
      },
      { level: 'cover', can_write: false, stamp: null, names: { g1: 'Guard One' } },
    )
    const seen = toView(r, storeState(r, NOW), { people: { u1: 'Person Who Checked' }, compare: true })
    const json = JSON.stringify(seen)
    for (const other of ['version', 'value', 'Person Who Checked', 'differences', 'rounded', 'compare', 'copied']) {
      expect(json).not.toContain(`"${other}`)
    }
  })

  it('lists a rounded day and a day that differs from the DMC, and names who checked and copied', () => {
    const r = read(
      {
        roster: [span('g1', D, D), span('g2', D, D)], records: [rec('g1'), { ...rec('g2'), hours_rendered: 12.5, hours_worked: 12.5 }],
        days: [day()], relief: [{ guard_id: 'g2', work_date: D, arrived: false, reason: 'Relief was late' }],
        period: {
          status: 'checked', checked_by: 'u1', checked_at: NOW, copied_by: 'u2', copied_at: NOW, copied_print: 'print-of-another-text',
        },
      },
      { names: { g1: 'Guard One', g2: 'Guard Two' } },
    )
    const seen = full(r, { people: { u1: 'Person Who Checked', u2: 'Person Who Copied' } })
    expect(seen.rounded).toEqual([
      { guardId: 'g2', date: D, shift: 'DS', typed: 12.5, ordered: 12, reason: 'Relief was late', arrived: false },
    ])
    expect(seen.differences).toEqual([
      { guardId: 'g1', date: D, page: { kind: 'worked', shift: 'DS', hours: 10 }, dmc: { kind: 'worked', shift: 'DS', hours: 12 } },
    ])
    expect(seen.period?.by).toBe('Person Who Checked')
    expect(seen.copied).toEqual({ by: 'Person Who Copied', at: NOW, changed: true })
    expect(seen.lines.find((l) => l.guardId === 'g1')!.days[0]).toMatchObject({ version: 3, value: 'count DS 10' })
    expect(JSON.stringify(seen)).not.toContain('"u1"')
  })

  it('names the other store of a two-store question only where the read shows it, and says when its claim is gone', () => {
    const facts = { roster: [span('g1', D, D)], elsewhere: [claim], requests: [ask()] }
    expect(full(read(facts), { stores: { s2: 'Synthetic Branch Two' } }).requests[0]).toMatchObject({
      other: { id: 's2', store: 'Synthetic Branch Two', hours: 10 }, claimGone: false,
    })
    // Hidden: the read nulls the store and the hours, so there is only that there is one.
    const hidden = read({
      ...facts, elsewhere: [{ ...claim, detachment_id: null, hours: null, from: null }], requests: [ask({ other_detachment_id: null })],
    })
    expect(full(hidden, { stores: { s2: 'Synthetic Branch Two' } }).requests[0]).toMatchObject({
      other: { id: null, store: null, hours: null }, claimGone: false,
    })
    expect(full(read({ ...facts, elsewhere: [] })).requests[0].claimGone).toBe(true)
    // A guard off this store's list: the read looks at no other store for them, so whether the claim is gone is not known.
    expect(full(read({ ...facts, roster: [], elsewhere: [] })).requests[0].claimGone).toBeNull()
    // The same from the store that did not ask. Catches: it is told no hours are left and offered only closing, refused while a third store has them.
    const second = { ...facts, elsewhere: [], requests: [ask({ detachment_id: 's2', other_detachment_id: 's1' })] }
    expect(full(read({ ...second, roster: [] })).requests[0].claimGone).toBeNull()
    expect(full(read(second)).requests[0].claimGone).toBe(true)
    // A third store says worked. Catches: the card cannot tell this store's own hours from none, and offers an answer that is always refused.
    const third = { ...second, elsewhere: [{ ...claim, detachment_id: 's3' }] }
    expect(full(read(third)).requests[0]).toMatchObject({ claimGone: false, claimedHere: false })
    expect(full(read({ ...third, records: [rec('g1')] })).requests[0]).toMatchObject({ claimGone: false, claimedHere: true })
  })

  // Catches: a form that does not ask what the save refuses without, or a card listing a day its answer leaves alone.
  it('marks the days that rest on nothing and what a waiting day waits for, and gives a covering SA neither', () => {
    const up = (guard_id: string) => ask({ id: `q-${guard_id}`, kind: 'sent_up', guard_id, other_detachment_id: null })
    const facts = {
      roster: ['g1', 'g2', 'g3', 'g4'].map((g) => span(g, D, D)),
      records: [{ ...rec('g2'), status: 'day_off' }, rec('g3')],
      days: [
        day({ guard_id: 'g3', needs: ['over_order'], seen_record: rec('g3') }),
        day({ guard_id: 'g4', kind: 'day_off', shift: null, hours: null, seen_record: null }),
      ],
      requests: [up('g1'), up('g2')],
    }
    const days = Object.fromEntries(full(read(facts)).lines.map((l) => [l.guardId, l.days[0]]))
    expect(['g1', 'g2', 'g3', 'g4'].filter((g) => 'unbacked' in days[g])).toEqual(['g1', 'g4'])
    expect(days.g3).toMatchObject({ waitsFor: { needs: ['over_order'], shift: 'DS' } })
    const cover = JSON.stringify(view(read(facts, { level: 'cover', can_write: false, stamp: null })))
    for (const key of ['unbacked', 'waitsFor', 'needs']) expect(cover).not.toContain(key)
  })

  it('does not offer a check or a button on a day whose other half waits at another store', () => {
    // g2 fills the post, so the store is ready but for what waits.
    const facts = {
      roster: [span('g1', D, D), span('g2', D, D)], records: [rec('g2')],
      days: [day({ kind: 'other_store', shift: null, hours: null, how: 'changed', seen_record: null })],
    }
    const free = full(read(facts))
    const held = full(read(facts, { here_waits: [{ guard_id: 'g1', work_date: D }] }))
    expect(free.lines[0].days[0]).not.toHaveProperty('waitsElsewhere')
    expect(held.lines[0].days[0].waitsElsewhere).toBe(true)
    expect([free.status, held.status]).toEqual(['ready', 'to_settle'])
  })
})

describe('toView: the days set by hand', () => {
  it('lists only days set by hand, with how the SA knew and no note, and gives a covering SA none', () => {
    const saved = (date: string, over: Partial<SavedDay>): SavedDay => ({
      guard_id: 'g1', work_date: date, kind: 'worked', shift: 'DS', hours: 12, how: 'record', reason: null, known_by: null, note: null,
      needs: [], version: 1, saved_by: 'u1', saved_at: NOW, seen_record: rec('g1', date), seen_elsewhere: [], moved: false,
      elsewhere_changed: false, ...over,
    })
    const facts = {
      served: [D, '2026-12-02'], roster: [span('g1', D, '2026-12-02')], records: [rec('g1')],
      days: [saved(D, {}), saved('2026-12-02', { how: 'filled', known_by: 'visited', note: 'Typed words', seen_record: null })],
    }
    const seen = view(read(facts, { names: { g1: 'Guard One' } })) as { byHand?: unknown }
    expect(seen.byHand).toEqual([{ guardId: 'g1', date: '2026-12-02', kind: 'worked', hours: 12, how: 'filled', knownBy: 'visited' }])
    const covering = view(read(facts, { level: 'cover', can_write: false, stamp: null, names: { g1: 'Guard One' } }))
    expect(covering).not.toHaveProperty('byHand')
    expect(JSON.stringify(covering)).not.toContain('visited')
  })
})

describe('toView: the guards added by hand', () => {
  const added = [{ id: 'a1', guard_id: 'g1', from_date: D, to_date: D }]

  // Catches: a page that breaks before the migration is live, an add with no id to take it off by, or adds shown to a covering SA.
  it('carries the adds, reads a reply without them as none, and gives a covering SA none', () => {
    const facts = { roster: [span('g1', D, D)] }
    const names = { g1: 'Guard One' }
    expect(view(read(facts, { names, added }))).toHaveProperty('added', [{ id: 'a1', guardId: 'g1', from: D, to: D }])
    expect(view(read(facts, { names }))).toHaveProperty('added', [])
    const cover = view(read(facts, { names, added, level: 'cover', can_write: false, stamp: null }))
    expect(cover).not.toHaveProperty('added')
    expect(JSON.stringify(cover)).not.toContain('a1')
  })
})
