import { describe, expect, it } from 'vitest'
import { parseUirQueueParams } from '@/lib/uir/queue-filters'
import {
  boardEntries, copyListText, filterStores, matchesSearch, splitNowEarlier, uirLine, uirLines, uirQueueHref,
  type BoardFilter,
} from '../board-logic'
import { duty, filing, mark, sections, shift, store } from './fixtures'

describe('uirQueueHref', () => {
  // FAILS IF the link goes to the McDonald's queue for Planet Sports, or uses params the queue does not read.
  it.each([
    ['mcdonalds', '/dashboard/reports/securityassistant/uir'],
    ['planet-sports', '/dashboard/reports/securityassistant/planet-sports/uir'],
  ] as const)('%s: its own queue, dated as the queue reads it', (client, path) => {
    const url = new URL(uirQueueHref(client, '2026-12-30', false), 'http://x')
    expect(url.pathname).toBe(path)
    expect(parseUirQueueParams(url.searchParams)).toMatchObject({ from: '2026-12-30', to: '2026-12-30' })
  })

  // FAILS IF an incident at 2:00 AM falls outside the night's link.
  it('runs a night to the next morning, across a month end', () => {
    const url = new URL(uirQueueHref('mcdonalds', '2026-12-31', true), 'http://x')
    expect(parseUirQueueParams(url.searchParams)).toMatchObject({ from: '2026-12-31', to: '2027-01-01' })
  })

  // FAILS IF the link filters on a post id: the queue matches `store` on a column guard reports leave empty.
  it('sends no store filter', () => {
    expect(uirQueueHref('mcdonalds', '2026-12-30', false)).not.toContain('store=')
  })
})

const done = () => shift('completed', { over: true, reported: 1 })
// One store per state the tiles tell apart.
const table = sections(
  store('full', { dsShift: shift('on_duty', { running: true, have: 1 }), nsShift: shift('due') }),
  store('partial', { dsShift: shift('partial_on_duty', { running: true, have: 1, required: 2, needsAction: true }) }),
  store('none', { dsShift: shift('no_start', { running: true, needsAction: true }) }),
  store('grace', { dsShift: shift('due', { running: true }) }),
  store('lastOnly', { dsShift: done(), lastNight: shift('no_end', { over: true, needsAction: true }) }),
  store('quiet', { dsShift: done(), nsShift: shift('due') }),
)

describe('filterStores', () => {
  const entries = boardEntries(table)
  const listed = (filter: BoardFilter) => filterStores(entries, filter, 'today', new Map()).map((e) => e.store.id)

  // The tile shows this list's length, so each filter must list exactly the stores it names.
  it.each<[BoardFilter, string[]]>([
    ['all', ['full', 'partial', 'none', 'grace', 'lastOnly', 'quiet']],
    ['needs', ['partial', 'none', 'lastOnly']],
    ['full', ['full']],
    ['partial', ['partial']],
    ['none', ['none', 'grace']],
    ['due', ['full', 'grace', 'quiet']],
    ['uir', []],
  ])('%s', (filter, ids) => {
    expect(listed(filter)).toEqual(ids)
  })

  // FAILS IF an item that is already over is listed above the shift running now.
  it('splits Now from Earlier', () => {
    const { now, earlier } = splitNowEarlier(filterStores(entries, 'needs', 'today', new Map()))
    expect(now.map((e) => e.store.id)).toEqual(['partial', 'none'])
    expect(earlier.map((e) => e.store.id)).toEqual(['lastOnly'])
  })

  // FAILS IF the copied message drops a shift, or carries more than store, shift and status.
  it('copies one line per listed store', () => {
    expect(copyListText(filterStores(entries, 'needs', 'today', new Map()))).toBe(
      'Store partial: Day shift, 1 of 2 on duty\nStore none: Day shift, No Start\nStore lastOnly: Last night, No End')
  })
})

describe('uirLine', () => {
  it.each([
    ['on duty, none yet', { count: 0 }, false, 'UIR 0 of 2 so far', 'quiet'],
    ['over, none', { count: 0 }, true, 'No UIR', 'warning'],
    ['over, one', { count: 1 }, true, '1 UIR', 'warning'],
    ['over, two', { count: 2 }, true, '2 UIRs', 'ok'],
    ['not owed, one', { count: 1, owed: false }, true, '1 UIR', 'quiet'],
    ['count not read', { count: null }, true, 'Could not check UIR', 'quiet'],
  ] as const)('%s', (_name, over, ended, text, tone) => {
    expect(uirLine(mark(over), ended)).toMatchObject({ text, tone })
  })

  // FAILS IF Planet Sports (not owed) warns, or a failed read reads as "No UIR".
  it('says nothing when there is nothing to report and nothing is known to be owed', () => {
    expect(uirLine(mark({ count: 0, owed: false }), true)).toBeNull()
    expect(uirLine(mark({ count: 0, owed: null }), true)).toBeNull()
    expect(uirLine(mark({ count: null, owed: null }), true)).toBeNull()
  })
})

describe('uirLines', () => {
  const ended = duty({ startId: 's1', endId: 'e1', end: filing('2026-12-30T12:00:00+08:00') })
  const again = duty({ startId: 's2' })

  // FAILS IF one guard's two duties show the warning twice, or warn while he is still on his second duty.
  it('marks a guard once a date, on the duty still open', () => {
    const entries = boardEntries(sections(
      store('a', { dsShift: shift('completed', { over: true, duties: [ended] }) }),
      store('b', { nsShift: shift('on_duty', { running: true, duties: [again] }) }),
    ))
    const lines = uirLines(entries, { s1: mark(), s2: mark() })
    expect([...lines.keys()]).toEqual(['s2'])
    expect(lines.get('s2')).toMatchObject({ text: 'UIR 0 of 2 so far', short: false })
  })

  // FAILS IF the "UIR short" tile counts a guard who is still on duty, or misses one whose duty is over.
  it('the UIR short filter lists duties that are over and short', () => {
    const entries = boardEntries(sections(
      store('over', { dsShift: shift('completed', { over: true, duties: [ended] }) }),
      store('open', { dsShift: shift('on_duty', { running: true, duties: [duty({ guardId: 'g2', startId: 's3' })] }) }),
      store('noEnd', { dsShift: shift('no_end', { over: true, duties: [duty({ guardId: 'g3', startId: 's4' })] }) }),
    ))
    const lines = uirLines(entries, { s1: mark({ count: 1 }), s3: mark(), s4: mark() })
    expect(filterStores(entries, 'uir', 'today', lines).map((e) => e.store.id)).toEqual(['over', 'noEnd'])
  })
})

describe('matchesSearch', () => {
  const s = store('a', {
    dsShift: shift('on_duty', { duties: [duty({ guardName: 'Sampleton, Alpha' })], dayOffNames: ['Demoverde, Bravo'] }),
    lastNight: shift('completed', { duties: [duty({ guardName: 'Fixtureza, Charlie' })] }),
  })
  // FAILS IF a guard who is off, or who worked last night, cannot be found.
  it('matches the store and every guard named on it', () => {
    for (const q of ['store a', 'sampleton', 'DEMOVERDE', 'fixtureza', '  ']) expect(matchesSearch(s, q)).toBe(true)
    expect(matchesSearch(s, 'mockingbird')).toBe(false)
  })
})
