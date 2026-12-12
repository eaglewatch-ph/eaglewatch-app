// lib/experience/boomerang.test.ts
import { describe, expect, it } from 'vitest'
import {
  BOOMERANG_WINDOW_DAYS, buildReturnStarts, classifyReturn, boomerangKpi, boomerangSeries,
  boomerangByReason, boomerangStint,
  resolveReturnedFilter, filterByReturned, RETURNED_FILTER_LABELS,
} from './boomerang'
import { EXIT_BACKFILL_DATE, EXIT_BACKFILL_SOURCE } from './constants'
import type { EpisodeRow } from './types'

const TODAY = '2026-08-12'
// daysBetween('2026-02-10', TODAY) === 183 — the exact maturity edge.
const MATURITY_EDGE = '2026-02-10'

function ep(employee_id: string, start_date: string | null): EpisodeRow {
  return { employee_id, start_date, end_date: null, exit_reason: null, detachment_id: null }
}

describe('BOOMERANG_WINDOW_DAYS', () => {
  it('is 6 months of days', () => {
    expect(BOOMERANG_WINDOW_DAYS).toBe(183)
  })
})

describe('buildReturnStarts', () => {
  it('groups starts per guard, ascending', () => {
    const m = buildReturnStarts([ep('a', '2026-03-01'), ep('a', '2026-01-15'), ep('b', '2026-02-02')], TODAY)
    expect(m.get('a')).toEqual(['2026-01-15', '2026-03-01'])
    expect(m.get('b')).toEqual(['2026-02-02'])
  })

  it('drops null and future-dated starts', () => {
    const m = buildReturnStarts([ep('a', null), ep('a', '2026-09-01'), ep('a', '2026-05-05')], TODAY)
    expect(m.get('a')).toEqual(['2026-05-05'])
  })
})

describe('classifyReturn', () => {
  it('finds the earliest start strictly after the exit, inside the window', () => {
    const starts = buildReturnStarts([ep('a', '2026-02-01'), ep('a', '2026-03-01')], TODAY)
    const c = classifyReturn({ id: 'a', exitDate: '2026-01-01' }, starts, TODAY)
    expect(c).toEqual({ returnDate: '2026-02-01', returned: true, matured: true })
  })

  it('day 183 after the exit counts; day 184 does not', () => {
    // exit 2026-01-01 + 183 days = 2026-07-03
    const inWin = buildReturnStarts([ep('a', '2026-07-03')], TODAY)
    expect(classifyReturn({ id: 'a', exitDate: '2026-01-01' }, inWin, TODAY).returned).toBe(true)
    const outWin = buildReturnStarts([ep('a', '2026-07-04')], TODAY)
    const c = classifyReturn({ id: 'a', exitDate: '2026-01-01' }, outWin, TODAY)
    expect(c.returned).toBe(false)
    expect(c.returnDate).toBeNull()
  })

  it('a same-day start is NOT a return (an exit must not match its own one-day episode)', () => {
    const starts = buildReturnStarts([ep('a', '2026-01-01')], TODAY)
    expect(classifyReturn({ id: 'a', exitDate: '2026-01-01' }, starts, TODAY).returned).toBe(false)
  })

  it('the EARLIEST later start decides — a within-window start cannot be shadowed', () => {
    // Earliest after the exit is 40 days out (in-window, returned) even though
    // a much later start also exists.
    const starts = buildReturnStarts([ep('a', '2026-02-10'), ep('a', '2026-08-01')], TODAY)
    const c = classifyReturn({ id: 'a', exitDate: '2026-01-01' }, starts, TODAY)
    expect(c).toMatchObject({ returned: true, returnDate: '2026-02-10' })
  })

  it('maturity is exactly 183 days: the edge is matured, one day later is not', () => {
    const none = buildReturnStarts([], TODAY)
    expect(classifyReturn({ id: 'a', exitDate: MATURITY_EDGE }, none, TODAY).matured).toBe(true)
    expect(classifyReturn({ id: 'a', exitDate: '2026-02-11' }, none, TODAY).matured).toBe(false)
  })

  it('an unmatured exit with an observed return is returned but not matured', () => {
    const starts = buildReturnStarts([ep('a', '2026-07-15')], TODAY)
    const c = classifyReturn({ id: 'a', exitDate: '2026-07-01' }, starts, TODAY)
    expect(c).toEqual({ returnDate: '2026-07-15', returned: true, matured: false })
  })
})

describe('boomerangKpi', () => {
  const starts = buildReturnStarts([
    ep('back', '2026-01-20'),   // returned 19 days after a matured exit
    ep('late', '2026-08-01'),   // returned, but 212 days after — outside the window
    ep('early', '2026-07-20'),  // recent exit already back
  ], TODAY)
  const rows = [
    { id: 'back', exitDate: '2026-01-01', reason: 'resigned' },   // matured + returned
    { id: 'late', exitDate: '2026-01-01', reason: 'resigned' },   // matured, return too late
    { id: 'gone', exitDate: '2025-12-01', reason: 'dismissed' },  // matured, never returned
    { id: 'early', exitDate: '2026-07-01', reason: 'resigned' },  // recent + already back
    { id: 'fresh', exitDate: '2026-08-01', reason: 'resigned' },  // recent, nothing yet
  ]

  it('rates matured exits only; recent ones are reported separately', () => {
    expect(boomerangKpi(rows, starts, TODAY)).toEqual({
      pct: (1 / 3) * 100, returned: 1, matured: 3, recent: 2, recentReturned: 1, total: 5, backouts: 0,
    })
  })

  it('pct is null (not 0) when nothing has matured', () => {
    const k = boomerangKpi([{ id: 'fresh', exitDate: '2026-08-01', reason: 'resigned' }], starts, TODAY)
    expect(k.pct).toBeNull()
    expect(k.recent).toBe(1)
  })

  it('empty input rolls up to all-zero with null pct', () => {
    expect(boomerangKpi([], starts, TODAY)).toEqual({
      pct: null, returned: 0, matured: 0, recent: 0, recentReturned: 0, total: 0, backouts: 0,
    })
  })

  it('a back-out episode START never counts as a return for a real prior exit', () => {
    // Guard resigns for real, then accepts a new post 19 days later but
    // never reports (that episode is filed backout). Their only subsequent
    // event is another no-show — the resignation must NOT read as returned.
    const boStarts = buildReturnStarts([
      { employee_id: 'gone2', start_date: '2026-01-20', end_date: '2026-01-28', exit_reason: 'backout', detachment_id: null },
    ], TODAY)
    const k = boomerangKpi([{ id: 'gone2', exitDate: '2026-01-01', reason: 'resigned' }], boStarts, TODAY)
    expect(k.returned).toBe(0)
    expect(k.matured).toBe(1)
  })

  it('back-outs sit outside every figure — a later stint is a first hire, not a return', () => {
    // Same shape as the matured+returned 'back' row above, but filed as a
    // back-out: it must not enter matured/returned/total, only `backouts`.
    const withBackout = [
      ...rows,
      { id: 'bo', exitDate: '2026-01-01', reason: 'backout' },
    ]
    const bStarts = buildReturnStarts([
      ep('back', '2026-01-20'), ep('late', '2026-08-01'), ep('early', '2026-07-20'),
      ep('bo', '2026-01-20'), // would count as a return if backouts were leavers
    ], TODAY)
    expect(boomerangKpi(withBackout, bStarts, TODAY)).toEqual({
      pct: (1 / 3) * 100, returned: 1, matured: 3, recent: 2, recentReturned: 1, total: 5, backouts: 1,
    })
  })
})

describe('boomerangSeries', () => {
  it('buckets by exit month over the trailing 12 months, oldest first', () => {
    const starts = buildReturnStarts([ep('a', '2025-11-01')], TODAY)
    const rows = [
      { id: 'a', exitDate: '2025-10-01', reason: 'resigned' }, // returned in 31 days
      { id: 'b', exitDate: '2025-10-15', reason: 'resigned' }, // never returned
      { id: 'c', exitDate: '2026-08-02', reason: 'resigned' }, // current month — unmatured
    ]
    const series = boomerangSeries(rows, starts, TODAY)
    expect(series).toHaveLength(12)
    expect(series[0].month).toBe('2025-09')
    const oct = series.find(p => p.month === '2025-10')!
    expect(oct).toMatchObject({ returned: 1, matured: 2, pct: 50 })
    const aug = series.find(p => p.month === '2026-08')!
    expect(aug).toMatchObject({ matured: 0, recent: 1, pct: null })
    // A month with no exits at all is present but silent (null pct).
    expect(series.find(p => p.month === '2026-01')).toMatchObject({ total: 0, pct: null })
  })
})

describe('boomerangByReason', () => {
  const starts = buildReturnStarts([
    ep('awol1', '2026-01-15'),  // matured AWOL exit, back in 14 days
    ep('res1', '2026-08-01'),   // recent resignation, already back
  ], TODAY)
  const rows = [
    { id: 'awol1', exitDate: '2026-01-01', reason: 'awol_permanent' },
    { id: 'awol2', exitDate: '2026-01-01', reason: 'awol_permanent' }, // matured, gone
    { id: 'res1', exitDate: '2026-07-20', reason: 'resigned' },        // recent, back
    { id: 'dis1', exitDate: '2025-11-01', reason: 'dismissed' },       // matured, gone
  ]

  it('rolls up per reason, observed returns first', () => {
    const split = boomerangByReason(rows, starts, TODAY)
    expect(split.map(s => s.reason)).toEqual(['awol_permanent', 'resigned', 'dismissed'])
    expect(split[0]).toMatchObject({ reason: 'awol_permanent', matured: 2, returned: 1, pct: 50 })
    expect(split[1]).toMatchObject({ reason: 'resigned', matured: 0, recentReturned: 1, pct: null })
    expect(split[2]).toMatchObject({ reason: 'dismissed', matured: 1, returned: 0, pct: 0 })
  })

  it('ties between zero-return reasons break by matured count, then reason key', () => {
    const noReturns = boomerangByReason([
      { id: 'a', exitDate: '2025-10-01', reason: 'resigned' },
      { id: 'b', exitDate: '2025-10-01', reason: 'dismissed' },
      { id: 'c', exitDate: '2025-10-02', reason: 'dismissed' },
    ], buildReturnStarts([], TODAY), TODAY)
    expect(noReturns.map(s => s.reason)).toEqual(['dismissed', 'resigned'])
  })

  it('back-outs get no row at all', () => {
    const split = boomerangByReason([
      { id: 'a', exitDate: '2025-10-01', reason: 'resigned' },
      { id: 'b', exitDate: '2025-10-01', reason: 'backout' },
    ], buildReturnStarts([], TODAY), TODAY)
    expect(split.map(s => s.reason)).toEqual(['resigned'])
  })
})

describe('boomerangStint', () => {
  const open = (start: string | null) =>
    ({ start_date: start, end_date: null, exit_reason: null, source: 'movement' })
  const closed = (start: string | null, end: string | null, reason: string, source = 'movement') =>
    ({ start_date: start, end_date: end, exit_reason: reason, source })

  it('flags a current stint starting within 183 days of the prior terminal exit', () => {
    expect(boomerangStint([
      closed('2024-01-01', '2026-01-10', 'awol_permanent'),
      open('2026-03-01'),
    ])).toEqual({ exitDate: '2026-01-10', returnDate: '2026-03-01', reason: 'awol_permanent' })
  })

  it('null when the gap exceeds the window, when there is no open stint, and when there is no prior exit', () => {
    expect(boomerangStint([closed('2024-01-01', '2025-01-01', 'resigned'), open('2026-03-01')])).toBeNull()
    expect(boomerangStint([closed('2024-01-01', '2026-01-10', 'resigned')])).toBeNull()
    expect(boomerangStint([open('2026-03-01')])).toBeNull()
  })

  it('skips placeholder-dated exits and unknown_legacy closes', () => {
    expect(boomerangStint([
      closed('2024-01-01', EXIT_BACKFILL_DATE, 'resigned', EXIT_BACKFILL_SOURCE),
      open('2026-06-01'),
    ])).toBeNull()
    expect(boomerangStint([
      closed('2024-01-01', '2026-01-10', 'unknown_legacy'),
      open('2026-03-01'),
    ])).toBeNull()
  })

  it('judges against the LATEST exit before the current start, and ignores exits on/after it', () => {
    expect(boomerangStint([
      closed('2020-01-01', '2021-01-01', 'resigned'),   // old cycle — not the one to judge
      closed('2021-06-01', '2026-02-01', 'dismissed'),  // the relevant exit
      closed(null, '2026-09-01', 'resigned'),           // data mess: exit after the open start — ignored
      open('2026-03-01'),
    ])).toEqual({ exitDate: '2026-02-01', returnDate: '2026-03-01', reason: 'dismissed' })
  })

  it('uses the latest-starting open episode when siblings carry several', () => {
    expect(boomerangStint([
      closed('2024-01-01', '2026-02-01', 'resigned'),
      open('2026-02-15'),
      open(null),          // open with no start — unusable, skipped
      open('2026-03-10'),  // latest open start wins
    ])?.returnDate).toBe('2026-03-10')
  })

  it('never presents a stint after a back-out as a return — that is a first hire', () => {
    expect(boomerangStint([
      closed('2026-01-01', '2026-01-08', 'backout'),
      open('2026-02-01'),
    ])).toBeNull()
    // …but a REAL exit behind the back-out still gets judged (and here the
    // gap from it exceeds the window, so still no chip).
    expect(boomerangStint([
      closed('2023-01-01', '2025-01-01', 'resigned'),
      closed('2026-01-01', '2026-01-08', 'backout'),
      open('2026-02-01'),
    ])).toBeNull()
  })
})

describe('?returned= filter', () => {
  const starts = buildReturnStarts([ep('back', '2026-02-01'), ep('early', '2026-07-20')], TODAY)
  const rows = [
    { id: 'back', exitDate: '2026-01-01', reason: 'resigned' },  // matured + returned
    { id: 'gone', exitDate: '2026-01-01', reason: 'resigned' },  // matured, no return
    { id: 'early', exitDate: '2026-07-01', reason: 'resigned' }, // recent + already back
    { id: 'fresh', exitDate: '2026-08-01', reason: 'resigned' }, // recent, nothing yet
  ]

  it('resolves only the two known values', () => {
    expect(resolveReturnedFilter('yes')).toBe('yes')
    expect(resolveReturnedFilter('no')).toBe('no')
    expect(resolveReturnedFilter('maybe')).toBeNull()
    expect(resolveReturnedFilter(undefined)).toBeNull()
    expect(resolveReturnedFilter(null)).toBeNull()
  })

  it("'yes' includes unmatured confirmed returns", () => {
    expect(filterByReturned(rows, 'yes', starts, TODAY).map(r => r.id)).toEqual(['back', 'early'])
  })

  it("'no' is matured-only — a recent exit with no return yet is not 'didn't return'", () => {
    expect(filterByReturned(rows, 'no', starts, TODAY).map(r => r.id)).toEqual(['gone'])
  })

  it('null filter passes rows through untouched', () => {
    expect(filterByReturned(rows, null, starts, TODAY)).toBe(rows)
  })

  it('has a label for every filter value', () => {
    expect(RETURNED_FILTER_LABELS.yes).toBeTruthy()
    expect(RETURNED_FILTER_LABELS.no).toBeTruthy()
  })

  it('back-outs match neither bucket under an active filter', () => {
    // A backout with an observed post-exit start would otherwise land in
    // 'yes'; without one it would land in 'no'. Both must drop it.
    const bo = [
      { id: 'back', exitDate: '2026-01-01', reason: 'backout' },
      { id: 'gone', exitDate: '2026-01-01', reason: 'backout' },
    ]
    expect(filterByReturned(bo, 'yes', starts, TODAY)).toEqual([])
    expect(filterByReturned(bo, 'no', starts, TODAY)).toEqual([])
  })
})
