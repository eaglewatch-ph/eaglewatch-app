import { describe, it, expect } from 'vitest'
import { buildStatHeadlines, type HeadlineKey, type PeriodPair } from './headlines'
import { addDaysPHT, eachDayPHT } from '@/lib/datetime/pht'
import { PERIOD, goldenRows, importState, stateFor, app } from './__tests__/headlines-fixture'
import type { ImportStateRow, StatRow } from './types'

// Synthetic data only.
const find = (h: ReturnType<typeof buildStatHeadlines>, key: HeadlineKey) => h.items.find((i) => i.key === key)!

// A 7-day period and the 7 days before it, with state rows for all 14 days (what the server loads).
const FROM = '2026-11-02'
const W: PeriodPair = { from: FROM, to: '2026-11-08', prevFrom: '2026-10-26', prevTo: '2026-11-01' }
const CUR = eachDayPHT(W.from, W.to)
const PREV = eachDayPHT(W.prevFrom, W.prevTo)
const stateOf = (awaitingDays: string[]): ImportStateRow[] =>
  [...PREV, ...CUR].map((d) => importState(d, awaitingDays.includes(d)))

describe('buildStatHeadlines', () => {
  it('lists the six tiles, then movements in and out, then the two loan figures', () => {
    const h = buildStatHeadlines(goldenRows(), PERIOD, stateFor([]))
    expect(h.items.map((i) => i.key)).toEqual([
      'active_workforce', 'idof', 'net_movement', 'temporary_out', 'lacking_relievers', 'exits', 'movement_in', 'movement_out',
      'loans_started', 'loans_returned',
    ])
  })

  it('golden: equals the Overview tile numbers when nothing awaits', () => {
    // The literals below were read from a render of the Overview tab (OverviewTab.golden.test.tsx pins the same list).
    const h = buildStatHeadlines(goldenRows(), PERIOD, stateFor([]))
    expect(h.items.slice(0, 6).map((i) => [i.key, i.valueText, i.trend?.text, i.note])).toEqual([
      ['active_workforce', '1799', '10 more guards than the previous period ↑', null],
      ['idof', '1700 / 1750', '50 below authorized ↓', null],
      ['net_movement', '≈10', '≈10 higher than the previous period ↑', null],
      ['temporary_out', '40', '5 more out than the previous period ↑', null],
      ['lacking_relievers', '12 / 8', '3 fewer lacking than the previous period ↓', null],
      ['exits', '11', '1 more exit than the previous period ↑', null],
    ])
    expect(h).toMatchObject({ coveredThrough: PERIOD.to, awaitingDays: 0, provisional: false, pairedSuffix: '' })
  })

  it('golden with a gap: the one deliberate difference is the net note, which no longer claims coverage across the gap', () => {
    // 22 Oct awaits, 23-27 are covered, 28-29 await. The tile used to print "Through 27 Oct · 3 days awaiting import"
    // (the last covered day); the contiguous prefix is 21 Oct, so that is what may be claimed now.
    const h = buildStatHeadlines(goldenRows(), PERIOD, stateFor(['2026-10-22', '2026-10-28', '2026-10-29']))
    expect(h.items.slice(0, 6).map((i) => [i.key, i.valueText, i.trend?.text, i.note])).toEqual([
      ['active_workforce', '1799', '10 more guards than the previous period ↑', null],
      ['idof', '1700 / 1750', '50 below authorized ↓', null],
      ['net_movement', '≈7', '≈7 higher than the previous period ↑ (7 matched covered days of 10)', 'Through 21 Oct · 3 days awaiting import'],
      ['temporary_out', '40', '5 more out than the previous period ↑', null],
      ['lacking_relievers', '12 / 8', '3 fewer lacking than the previous period ↓', null],
      ['exits', '7', 'No change from the previous period → (7 matched covered days of 10)', '+4 so far in 3 awaiting days'],
    ])
    expect(h.coveredThrough).toBe('2026-10-21')
    expect(h.awaitingDays).toBe(3)
  })

  it('awaiting tail: exits note, provisional, covered-through and the paired suffix', () => {
    const rows: StatRow[] = [
      ...CUR.slice(0, 5).map((d) => app(d, 'resigned', 'total', 1)),
      app(CUR[5], 'dismissed', 'total', 2), app(CUR[6], 'dismissed', 'total', 1),
    ]
    const h = buildStatHeadlines(rows, W, stateOf([CUR[5], CUR[6]]))
    const exits = find(h, 'exits')
    expect(exits.note).toBe('+3 so far in 2 awaiting days')
    expect(exits.valueText).toBe('5')
    expect(exits.awaitingDays).toBe(2)
    expect(h.provisional).toBe(true)
    expect(h.coveredThrough).toBe(CUR[4])
    expect(h.pairedSuffix).toBe('(5 matched covered days of 7)')
  })

  it('nothing covered: import-fed lines read "—", never 0', () => {
    const h = buildStatHeadlines([], W, stateOf(CUR))
    for (const key of ['exits', 'net_movement', 'movement_in', 'movement_out'] as const) {
      const item = find(h, key)
      expect(item.valueText).toBe('—')
      expect(item.value).toBeNull()
      expect(item.valueText).not.toBe('0')
      expect(item.trend).toBeUndefined()
      expect(item.prevText).toBe('—')
    }
    expect(find(h, 'exits').note).toBe('No day covered yet · 7 days awaiting import')
    expect(h.coveredThrough).toBeNull()
    expect(h.awaitingDays).toBe(7)
  })

  it('"covered through" is the contiguous prefix, not the last covered day', () => {
    const h = buildStatHeadlines([], W, stateOf([CUR[2]]))
    expect(h.coveredThrough).toBe(CUR[1])
    expect(find(h, 'net_movement').note).toBe('Through 3 Nov · 1 day awaiting import')
    expect(find(h, 'movement_in').note).toBe('Through 3 Nov · 1 day awaiting import')
  })

  it('sum first, round once: 0.25 + 0.25 + 0.3 prints ≈0.8', () => {
    const rows = [
      app(CUR[0], 'movement_in', 'total', 0.25, 0.25), app(CUR[1], 'movement_in', 'total', 0.25, 0.25),
      app(CUR[2], 'movement_in', 'total', 0.3, 0.3),
    ]
    const h = buildStatHeadlines(rows, W, stateOf([]))
    const mi = find(h, 'movement_in')
    expect(mi.valueText).toBe('≈0.8')
    expect(mi.value).toBeCloseTo(0.8, 6)
    expect(mi.hasEstimate).toBe(true)
  })

  it('stock lines ignore awaiting and report the day the value came from', () => {
    const rows = [
      app(CUR[3], 'guard_balance', 'active_workforce', 1800), app(CUR[4], 'guard_balance', 'active_workforce', 1810),
      app(PREV[6], 'guard_balance', 'active_workforce', 1795),
    ]
    const h = buildStatHeadlines(rows, W, stateOf(CUR))
    const wf = find(h, 'active_workforce')
    expect(wf.valueText).toBe('1810')
    expect(wf.value).toBe(1810)
    expect(wf.asOfDay).toBe(CUR[4])
    expect(wf.importFed).toBe(false)
    expect(wf.awaitingDays).toBe(0)
    expect(wf.prevText).toBe('1795')
    expect(find(h, 'exits').asOfDay).toBeNull()
  })

  it('a stock line with no value reads "—" for both the value and the previous value', () => {
    const wf = find(buildStatHeadlines([], W, stateOf([])), 'active_workforce')
    expect([wf.valueText, wf.value, wf.prevText, wf.asOfDay]).toEqual(['—', null, '—', null])
  })

  it('unequal periods: 31 days against 30 pair 30 days', () => {
    const period: PeriodPair = { from: '2026-10-01', to: '2026-10-31', prevFrom: '2026-09-01', prevTo: '2026-09-30' }
    const h = buildStatHeadlines([], period, [])
    expect(h.pairedSuffix).toBe('(30 matched covered days of 31)')
  })

  describe('prevText (like with like)', () => {
    // Previous period: 1 resignation per day. Current: 1 per day, plus the last two days awaiting.
    const rows = (): StatRow[] => [
      ...PREV.map((d) => app(d, 'resigned', 'total', 1)),
      ...PREV.map((d) => app(d, 'movement_in', 'total', 2)),
      ...PREV.map((d) => app(d, 'movement_out', 'total', 1)),
      ...CUR.map((d) => app(d, 'resigned', 'total', 1)),
    ]

    it('awaiting days: the previous period is summed over the PAIRED days only', () => {
      const h = buildStatHeadlines(rows(), W, stateOf([CUR[5], CUR[6]]))
      expect(h.pairedSuffix).toBe('(5 matched covered days of 7)')
      expect(find(h, 'exits').prevText).toBe('5') // 5 paired days, not the full 7
      expect(find(h, 'movement_in').prevText).toBe('10')
      expect(find(h, 'net_movement').prevText).toBe('5') // (2 - 1) x 5
    })

    it('fully covered: the previous period is the whole previous period', () => {
      const h = buildStatHeadlines(rows(), W, stateOf([]))
      expect(h.pairedSuffix).toBe('')
      expect(find(h, 'exits').prevText).toBe('7')
      expect(find(h, 'movement_in').prevText).toBe('14')
      expect(find(h, 'movement_out').prevText).toBe('7')
      expect(find(h, 'net_movement').prevText).toBe('7')
    })

    it('an awaiting day in the previous period drops its twin from the paired sum', () => {
      const h = buildStatHeadlines(rows(), W, stateOf([PREV[0]]))
      expect(h.pairedSuffix).toBe('(6 matched covered days of 7)')
      expect(find(h, 'exits').prevText).toBe('6')
    })

    describe('unequal periods: the printed previous value and the trend use the SAME previous days', () => {
      const MTD: PeriodPair = { from: '2026-11-01', to: '2026-11-10', prevFrom: '2026-10-01', prevTo: '2026-10-31' }
      const oneExitPerDay = (days: string[]) => days.map((d) => app(d, 'resigned', 'total', 1))

      it('a covered month to date against a full 31-day month prints the paired previous days and says so', () => {
        const rows = [...oneExitPerDay(eachDayPHT('2026-10-01', '2026-10-31')), ...oneExitPerDay(eachDayPHT('2026-11-01', '2026-11-10'))]
        const h = buildStatHeadlines(rows, MTD, [])
        const exits = find(h, 'exits')
        expect(exits.valueText).toBe('10')
        expect(exits.prevText).toBe('10') // October 1-10, not all of October (31)
        expect(exits.trend?.text).toMatch(/^No change/)
        expect(h.prevTruncated).toBe('(first 10 of 31 days of the previous period)')
        expect(h.pairedSuffix).toBe('') // every current day is still matched
      })

      it('February against January: the same', () => {
        const feb: PeriodPair = { from: '2026-02-01', to: '2026-02-28', prevFrom: '2026-01-01', prevTo: '2026-01-31' }
        const rows = [...oneExitPerDay(eachDayPHT('2026-01-01', '2026-01-31')), ...oneExitPerDay(eachDayPHT('2026-02-01', '2026-02-28'))]
        const exits = find(buildStatHeadlines(rows, feb, []), 'exits')
        expect(exits.prevText).toBe('28')
        expect(exits.trend?.text).toMatch(/^No change/)
      })

      it('periods of the same length print the whole previous period and disclose nothing', () => {
        const h = buildStatHeadlines(rows(), W, stateOf([]))
        expect(h.prevTruncated).toBe('')
      })
    })

    it('stock lines: the previous period\'s latest value; "—" when absent', () => {
      const stock = [
        app(PREV[2], 'temporary_out', 'total', 30), app(PREV[5], 'temporary_out', 'total', 33),
        app(PREV[5], 'lacking_relievers_4_1', 'total', 9), app(PREV[5], 'lacking_relievers_6_1', 'total', 4),
        app(PREV[5], 'guard_balance', 'idof_deployed', 1700), app(PREV[5], 'guard_balance', 'idof_authorized', 1720),
      ]
      const h = buildStatHeadlines(stock, W, stateOf([]))
      expect(find(h, 'temporary_out').prevText).toBe('33')
      expect(find(h, 'lacking_relievers').prevText).toBe('9 / 4')
      expect(find(h, 'idof').prevText).toBe('1700 / 1720')
      expect(find(h, 'active_workforce').prevText).toBe('—')
    })

    it('an estimated previous sum prints ≈', () => {
      const est = PREV.map((d) => app(d, 'movement_in', 'total', 0.25, 0.25))
      expect(find(buildStatHeadlines(est, W, stateOf([])), 'movement_in').prevText).toBe('≈1.8')
    })
  })
})

// Guards the date helper the fixture above leans on.
describe('loan figures (PR 4b: app-only, never wait for an import)', () => {
  const loans = (days: string[], key: 'loans_started' | 'loans_returned', per: number): StatRow[] =>
    days.map((d) => app(d, key, 'total', per))

  it('counts EVERY day of the period, even days awaiting an import, with no note and no estimate', () => {
    const rows = [...loans(CUR, 'loans_started', 2), ...loans(PREV, 'loans_started', 1), ...loans(CUR, 'loans_returned', 1)]
    const h = buildStatHeadlines(rows, W, stateOf([CUR[5], CUR[6]]))
    const started = find(h, 'loans_started')
    expect(started).toMatchObject({
      label: 'Loans started', valueText: '14', value: 14, hasEstimate: false, prevText: '7',
      importFed: false, awaitingDays: 0, note: null, asOfDay: null,
    })
    expect(started.trend).toEqual({ text: '7 more loans than the previous period ↑', tone: 'neutral' })
    const returned = find(h, 'loans_returned')
    expect(returned).toMatchObject({ label: 'Loans returned', valueText: '7', value: 7, prevText: '—', importFed: false, note: null })
    expect(returned.trend).toBeUndefined()
    // the import-fed lines are still provisional; the loan figures do not change that
    expect(h.provisional).toBe(true)
    expect(h.awaitingDays).toBe(2)
    expect(find(h, 'movement_in').awaitingDays).toBe(2)
  })

  it('no loan row at all reads — (absent is not zero); a stored zero reads 0', () => {
    const none = buildStatHeadlines([], W, stateOf([]))
    for (const key of ['loans_started', 'loans_returned'] as const) {
      expect([find(none, key).valueText, find(none, key).value, find(none, key).prevText]).toEqual(['—', null, '—'])
    }
    const zeros = buildStatHeadlines([...loans(CUR, 'loans_started', 0), ...loans(PREV, 'loans_started', 0)], W, stateOf([]))
    expect(find(zeros, 'loans_started')).toMatchObject({ valueText: '0', value: 0, prevText: '0' })
    expect(find(zeros, 'loans_started').trend?.text).toBe('No change from the previous period →')
  })

  it('the previous value is cut to the current period\x27s day count and the trend compares the same days', () => {
    // October (31 days) against a 31-day previous window of 2 a day would be 62; a 10-day period reads only its first 10 days.
    const period: PeriodPair = { from: '2026-10-20', to: '2026-10-29', prevFrom: '2026-09-20', prevTo: '2026-10-19' }
    const prevDays = eachDayPHT(period.prevFrom, period.prevTo)
    const rows = [
      ...loans(eachDayPHT(period.from, period.to), 'loans_started', 1), ...loans(prevDays, 'loans_started', 2),
    ]
    const started = find(buildStatHeadlines(rows, period, []), 'loans_started')
    expect(started.valueText).toBe('10')
    expect(started.prevText).toBe('20') // 10 of the previous 30 days, 2 a day
    expect(started.trend?.text).toBe('10 fewer loans than the previous period ↓')
  })

  it('a current period longer than the previous one trends on the matched days and says so', () => {
    const period: PeriodPair = { from: '2026-03-01', to: '2026-03-31', prevFrom: '2026-02-01', prevTo: '2026-02-28' }
    const rows = [
      ...loans(eachDayPHT(period.from, period.to), 'loans_returned', 1), ...loans(eachDayPHT(period.prevFrom, period.prevTo), 'loans_returned', 1),
    ]
    const returned = find(buildStatHeadlines(rows, period, []), 'loans_returned')
    expect(returned.valueText).toBe('31') // the whole month
    expect(returned.prevText).toBe('28')
    expect(returned.trend?.text).toBe('No change from the previous period → (28 matched days of 31)')
  })

  it('loan figures are not exits, movements or net: those lines are unchanged by them', () => {
    const base = buildStatHeadlines(goldenRows(), PERIOD, stateFor([]))
    const withLoans = buildStatHeadlines(
      [...goldenRows(), ...loans(eachDayPHT(PERIOD.from, PERIOD.to), 'loans_started', 3)], PERIOD, stateFor([]),
    )
    expect(withLoans.items.slice(0, 8)).toEqual(base.items.slice(0, 8))
  })
})

describe('loan figures ignore the per-detachment rows (#1906)', () => {
  it('det:<id> and det:none rows beside the total leave both headline figures and trends unchanged', () => {
    const total = (days: string[], key: 'loans_started' | 'loans_returned', per: number): StatRow[] => days.map((d) => app(d, key, 'total', per))
    const split = (days: string[], key: 'loans_started' | 'loans_returned'): StatRow[] => days.flatMap((d) => [
      app(d, key, 'det:11111111-1111-4111-8111-111111111111', 1), app(d, key, 'det:none', 1),
    ])
    const base = [...total(CUR, 'loans_started', 2), ...total(PREV, 'loans_started', 1), ...total(CUR, 'loans_returned', 2)]
    const withSplit = [...base, ...split(CUR, 'loans_started'), ...split(PREV, 'loans_started'), ...split(CUR, 'loans_returned')]
    const a = buildStatHeadlines(base, W, stateOf([]))
    const b = buildStatHeadlines(withSplit, W, stateOf([]))
    expect(b.items).toEqual(a.items)
    expect(find(b, 'loans_started')).toMatchObject({ valueText: '14', prevText: '7' })
  })
})

describe('fixture days', () => {
  it('CUR/PREV are 7 consecutive days each', () => {
    expect(CUR).toHaveLength(7)
    expect(PREV).toHaveLength(7)
    expect(addDaysPHT(PREV[6], 1)).toBe(CUR[0])
  })
})
