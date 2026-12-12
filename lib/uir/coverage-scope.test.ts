import { describe, it, expect } from 'vitest'
import { coveredDetachmentIdsForClient, coveredReadGroups, mergeCoveredShortfall, mergeShortfallByDay } from '@/lib/uir/coverage-scope'
import type { NoUirDayRow, NoUirShortfallRow } from '@/lib/uir/queue-filters'

const W = (detachmentId: string, from: string, until: string) => ({ detachmentId, from, until })

describe('coveredReadGroups: disjoint segments, window final day left out (R1-B1 / R1-B3)', () => {
  it('leaves each window\'s final day out: its night-shift tail sits past the window, where RLS hides the UIRs', () => {
    expect(coveredReadGroups([W('d1', '2026-11-01', '2026-11-10')], ['d1'], '2026-11-01', '2026-11-30'))
      .toEqual([{ detachmentIds: ['d1'], from: '2026-11-01', to: '2026-11-09' }])
  })

  it('a period that ends inside the window keeps its own last day (the tail is still inside the window)', () => {
    expect(coveredReadGroups([W('d1', '2026-11-01', '2026-11-10')], ['d1'], '2026-11-01', '2026-11-05'))
      .toEqual([{ detachmentIds: ['d1'], from: '2026-11-01', to: '2026-11-05' }])
  })

  it('a one-day window leaves nothing to read', () => {
    expect(coveredReadGroups([W('d1', '2026-11-05', '2026-11-05')], ['d1'], '2026-11-01', '2026-11-30')).toEqual([])
  })

  it('two windows on one site in one period are two disjoint segments, never one clamped span', () => {
    expect(coveredReadGroups([W('d1', '2026-11-01', '2026-11-04'), W('d1', '2026-11-10', '2026-11-12')], ['d1'], '2026-11-01', '2026-11-30'))
      .toEqual([
        { detachmentIds: ['d1'], from: '2026-11-01', to: '2026-11-03' },
        { detachmentIds: ['d1'], from: '2026-11-10', to: '2026-11-11' },
      ])
  })

  it('overlapping windows on one site never read a day twice', () => {
    const groups = coveredReadGroups([W('d1', '2026-11-01', '2026-11-08'), W('d1', '2026-11-05', '2026-11-12')], ['d1'], '2026-11-01', '2026-11-30')
    expect(groups).toEqual([{ detachmentIds: ['d1'], from: '2026-11-01', to: '2026-11-11' }])
  })

  it('back-to-back windows on one site are one stretch: only the last day of the whole stretch is left out', () => {
    const groups = coveredReadGroups([W('d1', '2026-11-01', '2026-11-04'), W('d1', '2026-11-05', '2026-11-12')], ['d1'], '2026-11-01', '2026-11-30')
    expect(groups).toEqual([{ detachmentIds: ['d1'], from: '2026-11-01', to: '2026-11-11' }])
  })

  it('different sites with partly overlapping spans split at the boundaries so each day is read once', () => {
    const groups = coveredReadGroups([W('d1', '2026-11-01', '2026-11-08'), W('d2', '2026-11-05', '2026-11-12')], ['d1', 'd2'], '2026-11-01', '2026-11-30')
    expect(groups).toEqual([
      { detachmentIds: ['d1'], from: '2026-11-01', to: '2026-11-04' },
      { detachmentIds: ['d1', 'd2'], from: '2026-11-05', to: '2026-11-07' },
      { detachmentIds: ['d2'], from: '2026-11-08', to: '2026-11-11' },
    ])
  })

  it('ignores sites that are not asked about and windows outside the period', () => {
    expect(coveredReadGroups([W('d1', '2026-12-01', '2026-12-09'), W('dx', '2026-11-01', '2026-11-09')], ['d1'], '2026-11-01', '2026-11-30')).toEqual([])
  })
})

describe('coveredDetachmentIdsForClient: excludeWindowFinalDay', () => {
  const base = { clientDetachmentIds: ['d1'], ownDetachmentIds: [] as string[], from: '2026-11-10', to: '2026-11-10' }
  it('keeps a site whose window ends the report day by default', () => {
    expect(coveredDetachmentIdsForClient([W('d1', '2026-11-01', '2026-11-10')], base)).toEqual(['d1'])
  })
  it('drops it when the report day is the window\'s final day', () => {
    expect(coveredDetachmentIdsForClient([W('d1', '2026-11-01', '2026-11-10')], { ...base, excludeWindowFinalDay: true })).toEqual([])
    expect(coveredDetachmentIdsForClient([W('d1', '2026-11-01', '2026-11-11')], { ...base, excludeWindowFinalDay: true })).toEqual(['d1'])
  })
})

describe('mergeCoveredShortfall: partial per-segment aggregates are summed per guard', () => {
  const row = (over: Partial<NoUirShortfallRow>): NoUirShortfallRow => ({
    guard_id: 'g', zero_days: 0, one_days: 0, last_missed_date: '2026-11-01', last_store_id: null, last_detachment_id: null, home_detachment_id: null, ...over,
  })
  it('sums the days and keeps the latest last_missed row (with its site) and marks the guard view-only', () => {
    const out = mergeCoveredShortfall([
      [row({ zero_days: 1, last_missed_date: '2026-11-03', last_detachment_id: 'dA' })],
      [row({ zero_days: 1, one_days: 2, last_missed_date: '2026-11-11', last_detachment_id: 'dB' }), row({ guard_id: 'h', one_days: 1 })],
    ])
    expect(out).toEqual([
      row({ zero_days: 2, one_days: 2, last_missed_date: '2026-11-11', last_detachment_id: 'dB', view_only: true }),
      row({ guard_id: 'h', one_days: 1, view_only: true }),
    ])
  })
})

describe('mergeShortfallByDay: per-day counts of the own and covered reads are summed', () => {
  const d = (report_date: string, duty_guards: number, zero_guards: number, one_guards: number): NoUirDayRow => ({ report_date, duty_guards, zero_guards, one_guards })
  it('sums a day seen by several reads and returns the days ascending', () => {
    expect(mergeShortfallByDay([
      [d('2026-11-03', 5, 1, 1), d('2026-11-01', 4, 0, 0)],
      [d('2026-11-03', 2, 1, 0), d('2026-11-02', 1, 0, 1)],
    ])).toEqual([d('2026-11-01', 4, 0, 0), d('2026-11-02', 1, 0, 1), d('2026-11-03', 7, 2, 1)])
  })
  it('no reads, no days', () => { expect(mergeShortfallByDay([])).toEqual([]) })
})
