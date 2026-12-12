import { describe, it, expect } from 'vitest'
import { troubleStepKeys, stepRange, eventsInWindow, aggregateTroubleSites, applyWeights, dominantCategory, topTroubleSites, bubbleRadius, troubleSiteTrend, permittedCategories } from './aggregate'
import type { TroubleEvent } from './types'
import { CATEGORY_WEIGHTS_DEFAULT, type TroublePinIndex, type TroubleSite } from './types'

const ev = (date: string): TroubleEvent => ({ id: date, category: 'critical', detachmentId: 'd', lat: null, lng: null, date })

describe('troubleStepKeys (month)', () => {
  it('lists every month from earliest event to today inclusive', () => {
    const events = [ev('2026-02-10'), ev('2026-05-01')]
    expect(troubleStepKeys(events, '2026-06-15', 'month')).toEqual([
      '2026-02', '2026-03', '2026-04', '2026-05', '2026-06',
    ])
  })
  it('returns just todays month when no events', () => {
    expect(troubleStepKeys([], '2026-06-15', 'month')).toEqual(['2026-06'])
  })
})

describe('troubleStepKeys (week)', () => {
  it('lists Monday-anchored week starts from earliest event to today', () => {
    // 2026-06-01 is a Monday; 2026-06-15 is a Monday.
    const keys = troubleStepKeys([ev('2026-06-03')], '2026-06-15', 'week')
    expect(keys[0]).toBe('2026-06-01')
    expect(keys[keys.length - 1]).toBe('2026-06-15')
  })
})

describe('stepRange', () => {
  it('month range spans the whole month', () => {
    expect(stepRange('2026-05', 'month')).toEqual({ start: '2026-05-01', end: '2026-05-31' })
  })
  it('week range spans Monday..Sunday', () => {
    expect(stepRange('2026-06-01', 'week')).toEqual({ start: '2026-06-01', end: '2026-06-07' })
  })
})

describe('eventsInWindow', () => {
  const events: TroubleEvent[] = [
    { id: 'a', category: 'critical', detachmentId: 'd', lat: null, lng: null, date: '2026-04-10' },
    { id: 'b', category: 'awol', detachmentId: 'd', lat: null, lng: null, date: '2026-05-05' },
    { id: 'c', category: 'biometric', detachmentId: 'd', lat: null, lng: null, date: '2026-05-20' },
    { id: 'd', category: 'critical', detachmentId: 'd', lat: null, lng: null, date: '2026-06-01' },
  ]
  it('window mode = only the selected month', () => {
    const r = eventsInWindow(events, { mode: 'window', stepKey: '2026-05', unit: 'month' })
    expect(r.map((e) => e.id).sort()).toEqual(['b', 'c'])
  })
  it('cumulative mode = everything up to and including the month', () => {
    const r = eventsInWindow(events, { mode: 'cumulative', stepKey: '2026-05', unit: 'month' })
    expect(r.map((e) => e.id).sort()).toEqual(['a', 'b', 'c'])
  })
})

describe('applyWeights', () => {
  it('weights critical ×3 by default', () => {
    expect(applyWeights({ critical: 2, biometric: 1 } as never, CATEGORY_WEIGHTS_DEFAULT)).toBe(7)
  })
  it('unweighted when all weights are 1', () => {
    const flat = { critical: 1, biometric: 1, discipline: 1, awol_unverified: 1, awol: 1, awol_notice_sent: 1 }
    expect(applyWeights({ critical: 2, awol: 3 } as never, flat as never)).toBe(5)
  })
})

describe('dominantCategory', () => {
  it('picks the highest weighted contributor', () => {
    // biometric 4×1=4 vs critical 1×3=3 → biometric wins on weighted
    expect(dominantCategory({ biometric: 4, critical: 1 } as never, CATEGORY_WEIGHTS_DEFAULT)).toBe('biometric')
  })
})

describe('aggregateTroubleSites', () => {
  const pinIndex: TroublePinIndex = new Map([
    ['det-1', { name: 'Glorietta', lat: 14.5, lng: 121.0 }],
  ])
  it('groups by detachment, resolves coords, counts unmapped', () => {
    const events: TroubleEvent[] = [
      { id: '1', category: 'critical', detachmentId: 'det-1', lat: null, lng: null, date: '2026-05-01' },
      { id: '2', category: 'awol', detachmentId: 'det-1', lat: null, lng: null, date: '2026-05-02' },
      { id: '3', category: 'critical', detachmentId: 'det-X', lat: null, lng: null, date: '2026-05-03' }, // unmapped
    ]
    const { sites, unmappedCount } = aggregateTroubleSites(events, pinIndex, CATEGORY_WEIGHTS_DEFAULT)
    expect(unmappedCount).toBe(1)
    expect(sites).toHaveLength(1)
    expect(sites[0]).toMatchObject({ detachmentId: 'det-1', name: 'Glorietta', rawTotal: 2 })
    expect(sites[0].byCategory.critical).toBe(1)
    expect(sites[0].byCategory.awol).toBe(1)
    expect(sites[0].total).toBe(3 + 2) // critical×3 + awol×2
  })
  it('falls back to own coords for critical incidents off the pin index', () => {
    const events: TroubleEvent[] = [
      { id: '1', category: 'critical', detachmentId: 'det-X', lat: 10, lng: 122, date: '2026-05-01' },
    ]
    const { sites, unmappedCount } = aggregateTroubleSites(events, pinIndex, CATEGORY_WEIGHTS_DEFAULT)
    expect(unmappedCount).toBe(0)
    expect(sites[0]).toMatchObject({ lat: 10, lng: 122 })
  })
})

const site = (id: string, total: number): TroubleSite => ({
  detachmentId: id, name: id, lat: 0, lng: 0, byCategory: {} as never,
  total, rawTotal: total, dominant: 'critical',
})

describe('topTroubleSites', () => {
  it('sorts by total desc and caps to n', () => {
    const r = topTroubleSites([site('a', 2), site('b', 9), site('c', 5)], 2)
    expect(r.map((s) => s.detachmentId)).toEqual(['b', 'c'])
  })
})

describe('bubbleRadius', () => {
  it('returns the min radius for a single event and grows with count', () => {
    expect(bubbleRadius(1, 9)).toBeGreaterThanOrEqual(8)
    expect(bubbleRadius(9, 9)).toBeGreaterThan(bubbleRadius(1, 9))
    expect(bubbleRadius(9, 9)).toBeLessThanOrEqual(34)
  })
  it('handles maxTotal 0 without NaN', () => {
    expect(Number.isFinite(bubbleRadius(0, 0))).toBe(true)
  })
})

describe('permittedCategories', () => {
  it('includes only categories whose section is allowed', () => {
    // deployment=true → critical, awol_unverified, awol, awol_notice_sent
    // manhour=false → biometric excluded
    // discipline=false → discipline excluded
    const cats = permittedCategories({ deployment: true, manhour: false, discipline: false })
    expect(cats).toContain('critical')
    expect(cats).toContain('awol_unverified')
    expect(cats).toContain('awol')
    expect(cats).toContain('awol_notice_sent')
    expect(cats).not.toContain('biometric')
    expect(cats).not.toContain('discipline')
  })
  it('returns empty when all sections are denied', () => {
    expect(permittedCategories({ deployment: false, manhour: false, discipline: false })).toEqual([])
  })
  it('returns all categories when all sections are allowed', () => {
    const cats = permittedCategories({ deployment: true, manhour: true, discipline: true })
    expect(cats).toHaveLength(6)
  })
})

describe('troubleSiteTrend', () => {
  const ev = (id: string, det: string, date: string): TroubleEvent =>
    ({ id, category: 'critical', detachmentId: det, lat: null, lng: null, date })
  it('returns one raw count per step for the given detachment (window per step)', () => {
    const events = [ev('a','d1','2026-04-10'), ev('b','d1','2026-05-05'),
                    ev('c','d1','2026-05-20'), ev('d','d2','2026-05-05')]
    const steps = ['2026-04','2026-05','2026-06']
    expect(troubleSiteTrend(events, 'd1', steps, 'month')).toEqual([1,2,0])
    expect(troubleSiteTrend(events, 'd2', steps, 'month')).toEqual([0,1,0])
  })
  it('ignores other detachments; empty input yields zeros', () => {
    expect(troubleSiteTrend([], 'd1', ['2026-05'], 'month')).toEqual([0])
  })
})
