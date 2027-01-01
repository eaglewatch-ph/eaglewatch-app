import { describe, expect, it } from 'vitest'
import { chipTotals, filtersToParams, groupOptions, matchesBase, parseFilters, type Filters, type StoreSummary } from '../filters'
import { buildList, defaultHalf, listedStores, waitingItems } from '../list'
import { storeState } from '../store-state'
import type { Rec, StoreRead, StoreRow } from '../types'

const ALL = { seesAll: true }

const sa = (employee_id: string) => ({ employee_id, name: `SA ${employee_id}` })
const row = (id: string, over: Partial<StoreRow> = {}): StoreRow => ({
  id, name: `Store ${id}`, area: 'NCR', store_group: null, store_group_name: null, type: 'company', sas: [sa('a')], compare: false,
  level: 'office', can_write: true, cover_dates: null, served: true, checked_at: null, ...over,
})

const summary = (over: Partial<StoreSummary> = {}): StoreSummary => ({
  status: 'to_settle', counts: { missing: 2, decide: 1, silentGuards: 0, handDays: 0, roundedDays: 0, waiting: 0 }, silentIds: [],
  counted: 0, ordered: 12, guards: ['Guard One'], checkedBy: null, checkedAt: null, copiedBy: null, copiedAt: null, print: 'p', ...over,
})

describe('the list of stores', () => {
  it('counts a store with two SAs once, under the first, and names the other', () => {
    const groups = buildList([row('s1', { sas: [sa('a'), sa('b')] })], new Map([['s1', summary()]]), ALL)
    expect(groups.map((g) => [g.name, g.stores.map((s) => [s.id, s.also])])).toEqual([['SA a', [['s1', ['SA b']]]]])
  })

  it('does not drop a store with no SA', () => {
    const groups = buildList([row('s1', { sas: [] })], new Map([['s1', summary()]]), ALL)
    expect(groups.map((g) => [g.name, g.stores.length])).toEqual([['Unassigned', 1]])
  })

  it('does not show a covered store\'s state, even when one was worked out', () => {
    const covered = row('s9', { level: 'cover', cover_dates: ['2026-12-03'] })
    const [group] = buildList([covered], new Map([['s9', summary()]]), { seesAll: false })
    expect(group.kind).toBe('covered')
    expect(group.stores.map((s) => [s.name, s.coverDates, s.summary])).toEqual([['Store s9', ['2026-12-03'], null]])
  })

  it('does not let a search move the chip counts', () => {
    const [group] = buildList([row('s1'), row('s2')], new Map([['s1', summary()], ['s2', summary({ status: 'ready' })]]), ALL)
    const counts = (q: string) => chipTotals(group.stores, parseFilters(new URLSearchParams({ q, status: 'ready' }), ALL))
    expect(counts('Store s1')).toEqual(counts(''))
    expect([counts('').all, counts('').to_settle, counts('').ready, counts('').missing]).toEqual([2, 1, 1, 4])
  })

  it('filters on the store group, a number in the database and text in the address, and lists groups by number', () => {
    const rows = [row('s1', { store_group: 10 }), row('s2', { store_group: 9, store_group_name: 'North' }), row('s3')]
    const [{ stores }] = buildList(rows, new Map(), ALL)
    expect(groupOptions(stores)).toEqual([{ value: '9', label: 'Group 9 · North' }, { value: '10', label: 'Group 10' }])
    const filters = parseFilters(new URLSearchParams({ group: '9' }), ALL)
    expect(stores.filter((s) => matchesBase(s, filters)).map((s) => s.id)).toEqual(['s2'])
  })

  it('does not open every store for an SA who has none', () => {
    const filters = parseFilters({ sa: 'nobody' }, ALL)
    expect(filters.sa).toBe('nobody')
    expect(listedStores([row('s1')], filters.sa)).toEqual({ rows: [], unknownSa: true })
  })
})

describe('the half month the page opens on', () => {
  it('is the one just ended only while stores there are not checked', () => {
    expect(defaultHalf('2026-12-16', 14)).toBe('2026-12-01')
    expect(defaultHalf('2026-12-16', 0)).toBe('2026-12-16')
  })
})

describe('the address', () => {
  it('gives back every filter that was written to it', () => {
    const filters: Filters = {
      half: '2026-12-16', sa: 'unassigned', area: 'Luzon', type: 'franchise', group: 'North 1', hand: true, status: 'look_again',
      q: 'dela cruz', view: 'day', day: '2026-12-17', store: '00000000-0000-4000-8000-000000000001',
    }
    expect(parseFilters(filtersToParams(filters), ALL)).toEqual(filters)
  })
})

describe('what waits', () => {
  it('lists an SA\'s own line for the head SA, so that somebody checks it', () => {
    const record: Rec = {
      guard_id: 'a', work_date: '2026-12-01', status: 'present', hours_rendered: 12, hours_worked: 12, shift: 'DS',
      time_in: '2026-12-01T07:00:00+08:00', time_out: '2026-12-01T19:00:00+08:00', source: 'soundoff', edited: false,
    }
    const read: StoreRead = {
      detachment_id: 's1', level: 'head_sa', can_write: true, stamp: 'x', names: { a: 'Assistant One' }, own_guard_ids: [], usual_shift: {},
      offers: [], answers: {},
      facts: {
        detachment_id: 's1', half_start: '2026-12-01', half_end: '2026-12-15',
        store: {
          id: 's1', status: 'operational', start_date: null, ds_count: 1, ns_count: 0, duty_ds_start: '07:00', duty_ds_end: '19:00',
          duty_ns_start: null, duty_ns_end: null, shift_cutoff_time: '07:00', client_id: 'c1', dar_owns_hours_from: null,
        },
        idofs: [], served: ['2026-12-01'], roster: [{ guard_id: 'a', from_date: '2026-12-01', to_date: '2026-12-01', via: 'assigned' }],
        records: [record], elsewhere: [], relief: [], days: [], empty_posts: [], requests: [], period: null, silent: [],
      },
    }
    const states = new Map([['s1', storeState(read, '2026-12-20T00:00:00+08:00')]])
    const items = waitingItems([read], states, { seesAll: true, rows: [row('s1')] })
    expect(items.map((i) => [i.what, i.guardName, i.storeName, i.by])).toEqual([['own_line', 'Assistant One', 'Store s1', 'head_sa']])
  })
})
