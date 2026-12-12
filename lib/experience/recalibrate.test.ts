import { describe, it, expect } from 'vitest'
import {
  completeOrganicMonths, monthlyOrganicNets, computeDrainThresholds, decideRecalNotification, MIN_ORGANIC_MONTHS,
} from './recalibrate'
import type { RecalResult } from './recalibrate'
import type { GainedRow, LostRow } from './types'

const gained = (hireDate: string, totalYears: number): GainedRow =>
  ({ id: 'g', name: '', code: null, hireDate, isRehire: false, detachmentId: null, detachment: '', ewYears: 0, outsideYears: 0, totalYears } as GainedRow)
const lost = (exitDate: string, totalYearsLost: number): LostRow =>
  ({ id: 'l', name: '', code: null, exitDate, reason: 'resigned', detachmentId: null, detachment: '', tenureAtExitYears: 0, totalYearsLost } as LostRow)

describe('completeOrganicMonths', () => {
  it('spans EXIT_TRACKING_START_MONTH → last complete month', () => {
    expect(completeOrganicMonths('2026-07-24')).toEqual(['2026-05', '2026-06'])
    expect(completeOrganicMonths('2026-11-01')).toEqual(['2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10'])
  })
  it('is empty before the first complete tracked month', () => {
    expect(completeOrganicMonths('2026-05-15')).toEqual([])
  })
  it('crosses year boundaries', () => {
    expect(completeOrganicMonths('2027-01-10')).toEqual(['2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'])
  })
})

describe('monthlyOrganicNets', () => {
  it('buckets by month and excludes the backfill day', () => {
    const nets = monthlyOrganicNets(
      [gained('2026-05-10', 2)],
      [lost('2026-05-27', 4467), lost('2026-05-30', 10), lost('2026-06-02', 30)],
      ['2026-05', '2026-06'],
    )
    expect(nets).toEqual([
      { month: '2026-05', gained: 2, lost: 10, net: -8 },
      { month: '2026-06', gained: 0, lost: 30, net: -30 },
    ])
  })
  it('ignores activity outside the month list (pre-tracking / current month)', () => {
    const nets = monthlyOrganicNets([gained('2026-04-01', 5)], [lost('2026-07-02', 9)], ['2026-05', '2026-06'])
    expect(nets.map(n => n.net)).toEqual([0, 0])
  })
})

describe('computeDrainThresholds', () => {
  const month = (m: string, net: number) => ({ month: m, gained: 0, lost: -net, net })
  const six = (nets: number[]) => nets.map((n, i) => month(`2026-${String(5 + i).padStart(2, '0')}`, n))
  it('refuses on fewer than MIN_ORGANIC_MONTHS months', () => {
    const r = computeDrainThresholds(six([-50, -60, -70, -80, -90, -100]).slice(0, 5))
    expect(r).toEqual({ updated: false, reason: 'insufficient-organic-months', monthsAvailable: 5 })
    expect(MIN_ORGANIC_MONTHS).toBe(6)
  })
  it('refuses when no month shows organic net loss', () => {
    const r = computeDrainThresholds(six([5, 10, 0, 3, 8, 2]))
    expect(r).toEqual({ updated: false, reason: 'no-organic-drain-observed', monthsAvailable: 6 })
  })
  it('sets warn = round10(1.5×worst), danger = 2×warn', () => {
    const r = computeDrainThresholds(six([-30, -82, -45, -60, -20, -75]))
    // worst = -82 → 1.5× = -123 → round10 = -120; floor (-60) not binding
    expect(r).toMatchObject({ updated: true, warn: -120, danger: -240 })
    if (r.updated) expect(r.basis.worstMonth).toEqual({ month: '2026-06', net: -82 })
  })
  it('applies the −60 warn floor in calm periods', () => {
    const r = computeDrainThresholds(six([-5, -10, -8, -12, -6, -9]))
    expect(r).toMatchObject({ updated: true, warn: -60, danger: -120 })
  })
})

describe('decideRecalNotification', () => {
  const updated = (warn: number, danger: number): RecalResult =>
    ({ updated: true, warn, danger, basis: { months: [], worstMonth: { month: '2026-06', net: warn } } })
  const refused = { updated: false, reason: 'insufficient-organic-months', monthsAvailable: 2 } as const

  it('never notifies on a thin-data refusal', () => {
    expect(decideRecalNotification(refused, { warn: -120, danger: -240 })).toEqual({ notify: false })
  })
  it('never notifies when the recompute lands on the same stored values', () => {
    expect(decideRecalNotification(updated(-120, -240), { warn: -120, danger: -240 })).toEqual({ notify: false })
  })
  it('notifies with old/new when the recompute differs from what was stored', () => {
    const d = decideRecalNotification(updated(-90, -180), { warn: -120, danger: -240 })
    expect(d).toEqual({
      notify: true,
      old: { warn: -120, danger: -240 },
      new: { warn: -90, danger: -180 },
    })
  })
  it('notifies on the very first calibration (previous = the hand-calibrated defaults)', () => {
    const d = decideRecalNotification(updated(-90, -180), { warn: -120, danger: -240 })
    expect(d.notify).toBe(true)
  })
})
