import { describe, it, expect } from 'vitest'
import {
  awaitingLabel, explainEstimate, formatDayMonth, formatDayRange, importChangesHref, importChangesLinks,
  importRunsForSpan, type ImportRunNote,
} from './import-explain'
import type { ImportStateRow } from './types'

function covered(day: string, run_day: string, window_start: string, batch_events: number | null = 72, batch_returns: number | null = 41): ImportStateRow {
  return { day, awaiting: false, run_day, window_start, batch_events, batch_returns }
}
const awaiting = (day: string): ImportStateRow => ({ day, awaiting: true, run_day: null, window_start: null, batch_events: null, batch_returns: null })
const before = (day: string): ImportStateRow => ({ day, awaiting: false, run_day: null, window_start: null, batch_events: null, batch_returns: null })

const run28: ImportRunNote = { runDay: '2026-10-28', windowStart: '2026-10-15', events: 72, returns: 0 }
const run21: ImportRunNote = { runDay: '2026-10-21', windowStart: '2026-10-15', events: 31, returns: 0 }

describe('date wording', () => {
  it('formats a day key as "28 Oct" without touching the runtime zone', () => {
    expect(formatDayMonth('2026-10-28')).toBe('28 Oct')
    expect(formatDayMonth('2026-01-01')).toBe('1 Jan')
  })
  it('collapses a range inside one month and spells out a cross-month one', () => {
    expect(formatDayRange('2026-10-15', '2026-10-28')).toBe('15–28 Oct')
    expect(formatDayRange('2026-09-28', '2026-10-05')).toBe('28 Sep – 5 Oct')
    expect(formatDayRange('2026-10-28', '2026-10-28')).toBe('28 Oct')
  })
})

describe('importRunsForSpan', () => {
  const state = [
    before('2026-10-10'),
    covered('2026-10-15', '2026-10-21', '2026-10-15', 31, 0), covered('2026-10-21', '2026-10-21', '2026-10-15', 31, 0),
    covered('2026-10-22', '2026-10-28', '2026-10-22', 72, 0), covered('2026-10-28', '2026-10-28', '2026-10-22', 72, 0),
    awaiting('2026-10-29'),
  ]
  it('lists the distinct imports covering a span, oldest first', () => {
    expect(importRunsForSpan(state, { from: '2026-10-15', to: '2026-10-29' }).map((r) => r.runDay)).toEqual(['2026-10-21', '2026-10-28'])
  })
  it('a single day names its own import with its batch sizes', () => {
    expect(importRunsForSpan(state, { from: '2026-10-22', to: '2026-10-22' })).toEqual([
      { runDay: '2026-10-28', windowStart: '2026-10-22', events: 72, returns: 0 },
    ])
  })
  it('ignores awaiting days, days before the first import and days outside the span', () => {
    expect(importRunsForSpan(state, { from: '2026-10-29', to: '2026-10-29' })).toEqual([])
    expect(importRunsForSpan(state, { from: '2026-10-10', to: '2026-10-10' })).toEqual([])
    expect(importRunsForSpan(state, { from: '2026-10-22', to: '2026-10-27' }).map((r) => r.runDay)).toEqual(['2026-10-28'])
  })
  it('is empty without import state', () => {
    expect(importRunsForSpan(undefined, { from: '2026-10-01', to: '2026-10-31' })).toEqual([])
  })
})

const withWindow = (
  day: string, run_day: string, window_end: string, first_run_day: string, window_start = '2026-10-29',
): ImportStateRow => ({ ...covered(day, run_day, window_start), window_end, first_run_day })

describe('windows: identity is the window end, not the run day', () => {
  // Two imports ran on 4 Nov; one covers through 3 Nov, the other through 2 Nov.
  const twoOnOneRunDay = [
    withWindow('2026-11-01', '2026-11-04', '2026-11-02', '2026-11-04', '2026-10-27'),
    withWindow('2026-11-03', '2026-11-04', '2026-11-03', '2026-11-04', '2026-11-03'),
  ]
  // Imports of 3 and 4 Nov are the same sheet (window ends 3 Nov): one window, run days 3 … 4.
  const oneWindowTwoRunDays = [
    withWindow('2026-10-30', '2026-11-04', '2026-11-03', '2026-11-03'),
    withWindow('2026-11-03', '2026-11-04', '2026-11-03', '2026-11-03'),
  ]
  it('keeps two windows that share a run day', () => {
    const runs = importRunsForSpan(twoOnOneRunDay, { from: '2026-11-01', to: '2026-11-03' })
    expect(runs.map((r) => [r.runDay, r.windowEnd])).toEqual([['2026-11-04', '2026-11-02'], ['2026-11-04', '2026-11-03']])
    expect(importChangesLinks(runs).map((l) => l.label)).toEqual([
      "View the 4 Nov import's changes (covers through 2 Nov) →",
      "View the 4 Nov import's changes (covers through 3 Nov) →",
    ])
  })
  it('merges the rows of one window into one entry whose links span first … last run day', () => {
    const runs = importRunsForSpan(oneWindowTwoRunDays, { from: '2026-10-30', to: '2026-11-03' })
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ runDay: '2026-11-04', windowEnd: '2026-11-03', firstRunDay: '2026-11-03' })
    expect(importChangesLinks(runs)).toEqual([{
      href: '/dashboard/admin/deployment/guard-movement?from=2026-11-03&to=2026-11-04',
      label: "View that import's changes →",
    }])
  })
  it('orders windows by end day, then run day', () => {
    const state = [
      withWindow('2026-11-03', '2026-11-04', '2026-11-03', '2026-11-04'),
      withWindow('2026-10-27', '2026-11-05', '2026-10-27', '2026-11-05'),
      withWindow('2026-11-01', '2026-11-04', '2026-11-02', '2026-11-04'),
    ]
    expect(importRunsForSpan(state, { from: '2026-10-27', to: '2026-11-03' }).map((r) => r.windowEnd))
      .toEqual(['2026-10-27', '2026-11-02', '2026-11-03'])
  })
  it('worded "imported 3–4 Nov, covers through 3 Nov" when run days and the end differ', () => {
    const runs = importRunsForSpan(oneWindowTwoRunDays, { from: '2026-11-03', to: '2026-11-03' })
    const text = explainEstimate({ value: 5, estimated: 2, runs }).text
    expect(text).toBe('≈5 = 3 filed + ≈2 spread from the import (imported 3–4 Nov, covers through 3 Nov; 72 status changes and 41 returns to duty over 29 Oct – 3 Nov)')
  })
  it('a single run day with an earlier end says "imported 4 Nov, covers through 3 Nov"', () => {
    const runs = importRunsForSpan([withWindow('2026-11-03', '2026-11-04', '2026-11-03', '2026-11-04', '2026-10-29')], { from: '2026-11-03', to: '2026-11-03' })
    expect(explainEstimate({ value: 5, estimated: 2, runs }).text).toContain('(imported 4 Nov, covers through 3 Nov; 72 status changes and 41 returns to duty over 29 Oct – 3 Nov)')
  })
  it('two windows of one run day are told apart by their ends', () => {
    const runs = importRunsForSpan(twoOnOneRunDay, { from: '2026-11-01', to: '2026-11-03' })
    expect(explainEstimate({ value: 5, estimated: 2, runs }).text)
      .toContain('spread from the imports of 4 Nov (covering through 2 and 3 Nov; 72 and 72 status changes)')
  })
  it('many windows are counted from the earliest first run day to the latest run day', () => {
    const day = (n: number) => `2026-11-${String(n).padStart(2, '0')}`
    const runs: ImportRunNote[] = [1, 2, 3, 4].map((end) => ({
      runDay: day(end + 5), windowEnd: day(end), firstRunDay: day(end + 4), windowStart: null, events: 1, returns: 0,
    }))
    expect(explainEstimate({ value: 5, estimated: 2, runs }).text).toContain('4 imports between 5 Nov and 9 Nov')
    expect(importChangesLinks(runs)).toEqual([{
      href: '/dashboard/admin/deployment/guard-movement?from=2026-11-05&to=2026-11-09', label: "View these imports' changes →",
    }])
  })
  it('absent window fields keep today\'s behaviour exactly (old schema)', () => {
    const old = [covered('2026-10-22', '2026-10-28', '2026-10-22'), covered('2026-10-28', '2026-10-28', '2026-10-22')]
    const runs = importRunsForSpan(old, { from: '2026-10-22', to: '2026-10-28' })
    expect(runs).toEqual([{ runDay: '2026-10-28', windowStart: '2026-10-22', events: 72, returns: 41 }])
    expect(explainEstimate({ value: 5, estimated: 2, runs }).text).toContain('spread from the 28 Oct import (72 status changes and 41 returns to duty over 22–28 Oct)')
  })
  it('window fields equal to the run day read like the old wording', () => {
    const same = [withWindow('2026-10-28', '2026-10-28', '2026-10-28', '2026-10-28', '2026-10-22')]
    const runs = importRunsForSpan(same, { from: '2026-10-28', to: '2026-10-28' })
    expect(explainEstimate({ value: 5, estimated: 2, runs }).text).toContain('spread from the 28 Oct import (')
  })
})

describe('links to the import\'s movements', () => {
  it('points at the movement queue\'s Acknowledged date filter for the run day', () => {
    expect(importChangesHref('2026-10-28')).toBe('/dashboard/admin/deployment/guard-movement?from=2026-10-28&to=2026-10-28')
    expect(importChangesHref('2026-10-14', '2026-10-28')).toBe('/dashboard/admin/deployment/guard-movement?from=2026-10-14&to=2026-10-28')
  })
  it('one import: "that import"; a few: one per import; many: one over the whole span', () => {
    expect(importChangesLinks([run28]).map((l) => l.label)).toEqual(["View that import's changes →"])
    expect(importChangesLinks([run21, run28]).map((l) => l.label)).toEqual([
      "View the 21 Oct import's changes →", "View the 28 Oct import's changes →",
    ])
    const many = ['2026-09-02', '2026-09-08', '2026-09-18', '2026-09-30'].map((runDay) => ({ ...run28, runDay }))
    const links = importChangesLinks(many)
    expect(links).toHaveLength(1)
    expect(links[0].href).toBe('/dashboard/admin/deployment/guard-movement?from=2026-09-02&to=2026-09-30')
    expect(importChangesLinks([])).toEqual([])
  })
})

describe('explainEstimate', () => {
  it('splits a day into the filed part and the spread part, naming the import and its window', () => {
    const e = explainEstimate({ value: 6.8, estimated: 4.8, runs: [run28] })
    expect(e.text).toBe('≈6.8 = 2 filed + ≈4.8 spread from the 28 Oct import (72 status changes over 15–28 Oct)')
  })
  it('drops the "filed" part when nothing exact was filed', () => {
    expect(explainEstimate({ value: 4.8, estimated: 4.8, runs: [run28] }).text)
      .toBe('≈4.8 = ≈4.8 spread from the 28 Oct import (72 status changes over 15–28 Oct)')
  })
  it('mentions the returns to duty the import recorded', () => {
    const e = explainEstimate({ value: 1.2, estimated: 1.2, runs: [{ ...run28, returns: 41 }] })
    expect(e.text).toContain('(72 status changes and 41 returns to duty over 15–28 Oct)')
  })
  it('a week or month names every import behind it', () => {
    const e = explainEstimate({ value: 14.3, estimated: 9.3, runs: [run21, run28] })
    expect(e.text).toBe('≈14.3 = 5 filed + ≈9.3 spread from the imports of 21 and 28 Oct (31 and 72 status changes)')
  })
  it('many imports are counted, not listed', () => {
    const many = ['2026-09-02', '2026-09-08', '2026-09-18', '2026-09-30'].map((runDay) => ({ ...run28, runDay }))
    expect(explainEstimate({ value: 30, estimated: 20, runs: many }).text)
      .toBe('≈30 = 10 filed + ≈20 spread from 4 imports between 2 Sep and 30 Sep')
  })
  it('signed derived rows: a negative estimated part subtracts', () => {
    expect(explainEstimate({ value: -3.2, estimated: -4.2, runs: [run28] }).text)
      .toBe('≈-3.2 = 1 filed − ≈4.2 spread from the 28 Oct import (72 status changes over 15–28 Oct)')
  })
  it('cancelling estimates say so instead of printing "≈0 spread"', () => {
    const e = explainEstimate({ value: 0, estimated: 0, runs: [run28] })
    expect(e.text).toBe('≈0 = 0 filed; the estimated parts spread from the 28 Oct import (72 status changes over 15–28 Oct) cancel out.')
  })
  it('Total and average cells say what the figure is', () => {
    expect(explainEstimate({ value: 6.8, estimated: 4.8, runs: [run28], scope: 'total' }).text).toMatch(/^≈6\.8 in total = 2 filed \+/)
    expect(explainEstimate({ value: 1.4, estimated: 0.4, runs: [run28], scope: 'average' }).text).toMatch(/^≈1\.4 on average per day = 1 filed \+/)
  })
  it('falls back to the plain meaning of ≈ without import state, and offers no link', () => {
    const e = explainEstimate({ value: 6.8, estimated: 4.8, runs: [] })
    expect(e.text).toMatch(/^≈6\.8 includes an estimate/)
    expect(e.links).toEqual([])
  })
})

describe('awaitingLabel', () => {
  it('a day just says awaiting; a bucket counts', () => {
    expect(awaitingLabel(1, 1)).toBe('awaiting import')
    expect(awaitingLabel(3, 7)).toBe('3 of 7 days awaiting')
  })
})
