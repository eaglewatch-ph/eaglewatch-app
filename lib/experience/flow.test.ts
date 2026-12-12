// lib/experience/flow.test.ts
import { describe, it, expect } from 'vitest'
import { classifyGained, gainedRows, lostRows, flowKpis, trendSeries, trailing12Months } from './flow'
import { DAYS_PER_YEAR } from './constants'
import type { EpisodeRow, GuardFact } from './types'

const TODAY = '2026-07-21'
const detName = (id: string | null) => (id ? `Det ${id}` : 'Unassigned')
const nameOf = (id: string) => `Guard ${id}`
const codeOf = (id: string) => `EW-${id}`

function fact(p: Partial<GuardFact> & { id: string }): GuardFact {
  return { det: null, st: 'on_duty', ew: 0, out: 0, hs: null, os: null, lx: null, ...p }
}

describe('classifyGained', () => {
  it('fresh hire brings 0 EW years (hs == os)', () => {
    // Hired ~30 days ago, no prior stint.
    const f = fact({ id: '1', ew: 30, hs: '2026-06-21', os: '2026-06-21' })
    const r = classifyGained(f, '2026-06-21', TODAY, 'ew')
    expect(r.isRehire).toBe(false)
    expect(r.years).toBeCloseTo(0, 2)
  })
  it('rehire brings prior EW years (hs < os)', () => {
    // 2 prior years (closed), rehired 30 days ago. ew = ~2y + 30d.
    const f = fact({
      id: '2', ew: Math.round(2 * DAYS_PER_YEAR) + 30,
      hs: '2020-01-01', os: '2026-06-21',
    })
    const r = classifyGained(f, '2026-06-21', TODAY, 'ew')
    expect(r.isRehire).toBe(true)
    expect(r.years).toBeCloseTo(2, 1)
  })
  it('include-outside adds outside years to gained', () => {
    const f = fact({ id: '3', ew: 30, out: Math.round(4 * DAYS_PER_YEAR), hs: '2026-06-21', os: '2026-06-21' })
    const r = classifyGained(f, '2026-06-21', TODAY, 'all')
    expect(r.years).toBeCloseTo(4, 1)
  })
})

describe('gainedRows', () => {
  it('dedups per guard (earliest window start = hire) and builds rows', () => {
    const facts = new Map<string, GuardFact>([
      ['2', fact({ id: '2', ew: Math.round(2 * DAYS_PER_YEAR) + 30, hs: '2020-01-01', os: '2026-06-21', det: 'A' })],
    ])
    const eps: EpisodeRow[] = [
      { employee_id: '2', start_date: '2026-06-21', end_date: null, exit_reason: null, detachment_id: null },
    ]
    const rows = gainedRows(eps, facts, { start: '2026-06-01', end: '2026-07-21' }, 'ew', TODAY, nameOf, codeOf, detName)
    expect(rows).toHaveLength(1)
    expect(rows[0].isRehire).toBe(true)
    expect(rows[0].hireDate).toBe('2026-06-21')
    expect(rows[0].ewYears).toBeCloseTo(2, 1)
  })
})

describe('gainedRows — back-outs', () => {
  it('a back-out episode start is not a gained event, and never steals the hire slot', () => {
    const facts = new Map<string, GuardFact>([
      ['8', fact({ id: '8', st: 'backout', ew: 0, det: 'HOME' })],
      ['9', fact({ id: '9', st: 'on_duty', ew: 10, det: 'HOME', os: '2026-07-15' })],
    ])
    const eps: EpisodeRow[] = [
      // Pure back-out: would have rendered a phantom "New hire · 0.0 yrs" row.
      { employee_id: '8', start_date: '2026-07-01', end_date: '2026-07-09', exit_reason: 'backout', detachment_id: null },
      // Backed out first, then genuinely hired in the same window: the
      // earlier back-out start must not win the earliest-start hire slot.
      { employee_id: '9', start_date: '2026-07-05', end_date: '2026-07-10', exit_reason: 'backout', detachment_id: null },
      { employee_id: '9', start_date: '2026-07-15', end_date: null, exit_reason: null, detachment_id: null },
    ]
    const rows = gainedRows(eps, facts, { start: '2026-07-01', end: '2026-07-21' }, 'ew', '2026-07-21', nameOf, codeOf, detName)
    expect(rows).toHaveLength(1)
    expect(rows[0].id).toBe('9')
    expect(rows[0].hireDate).toBe('2026-07-15')
  })
})

describe('lostRows', () => {
  it('years lost = total EW at exit; tenure-at-exit from closing stint; attributes to episode det', () => {
    const facts = new Map<string, GuardFact>([
      ['5', fact({ id: '5', st: 'resigned', ew: Math.round(3 * DAYS_PER_YEAR), det: 'HOME',
        lx: { d: '2026-07-10', r: 'resigned', det: 'CLOSE' } })],
    ])
    const eps: EpisodeRow[] = [
      { employee_id: '5', start_date: '2025-07-10', end_date: '2026-07-10', exit_reason: 'resigned', detachment_id: 'CLOSE' },
    ]
    const rows = lostRows(eps, facts, { start: '2026-07-01', end: '2026-07-21' }, 'ew', nameOf, codeOf, detName)
    expect(rows).toHaveLength(1)
    expect(rows[0].reason).toBe('resigned')
    expect(rows[0].exitDate).toBe('2026-07-10')
    expect(rows[0].detachment).toBe('Det CLOSE')       // closing episode det, not home
    expect(rows[0].totalYearsLost).toBeCloseTo(3, 1)
    expect(rows[0].tenureAtExitYears).toBeCloseTo(1, 1) // 2025-07-10 -> 2026-07-10
  })

  it('null tenure-at-exit when the closing episode has no start date (unknown, not 0)', () => {
    const facts = new Map<string, GuardFact>([
      ['6', fact({ id: '6', st: 'resigned', ew: Math.round(2 * DAYS_PER_YEAR), det: 'HOME',
        lx: { d: '2026-07-12', r: 'resigned', det: 'CLOSE' } })],
    ])
    const eps: EpisodeRow[] = [
      { employee_id: '6', start_date: null, end_date: '2026-07-12', exit_reason: 'resigned', detachment_id: 'CLOSE' },
    ]
    const rows = lostRows(eps, facts, { start: '2026-07-01', end: '2026-07-21' }, 'ew', nameOf, codeOf, detName)
    expect(rows).toHaveLength(1)
    expect(rows[0].tenureAtExitYears).toBeNull()
    expect(rows[0].totalYearsLost).toBeCloseTo(2, 1)   // years lost still counts
  })

  it('null tenure-at-exit for a back-out even when both dates exist — paperwork lag, not service', () => {
    const facts = new Map<string, GuardFact>([
      ['7', fact({ id: '7', st: 'backout', ew: 0, det: 'HOME',
        lx: { d: '2026-07-09', r: 'backout', det: 'CLOSE' } })],
    ])
    const eps: EpisodeRow[] = [
      // The classic prod shape: episode opened at hiring, back-out filed 8 days later.
      { employee_id: '7', start_date: '2026-07-01', end_date: '2026-07-09', exit_reason: 'backout', detachment_id: 'CLOSE' },
    ]
    const rows = lostRows(eps, facts, { start: '2026-07-01', end: '2026-07-21' }, 'ew', nameOf, codeOf, detName)
    expect(rows).toHaveLength(1)
    expect(rows[0].reason).toBe('backout')       // still a real exit — stays in the row set
    expect(rows[0].tenureAtExitYears).toBeNull() // but has no tenure to measure
  })
})

describe('flowKpis', () => {
  it('net = gained - lost; rehire share = rehire gained years / total gained years', () => {
    const gained = [
      { id: 'a', name: '', code: null, hireDate: '2026-07-01', isRehire: true, detachmentId: null, detachment: '', ewYears: 3, outsideYears: 0, totalYears: 3 },
      { id: 'b', name: '', code: null, hireDate: '2026-07-02', isRehire: false, detachmentId: null, detachment: '', ewYears: 0, outsideYears: 0, totalYears: 0 },
    ]
    const lost = [
      { id: 'c', name: '', code: null, exitDate: '2026-07-05', reason: 'resigned', detachmentId: null, detachment: '', tenureAtExitYears: 1, totalYearsLost: 2 },
    ]
    const k = flowKpis(gained, lost)
    expect(k.gainedYears).toBeCloseTo(3, 5)
    expect(k.lostYears).toBeCloseTo(2, 5)
    expect(k.netYears).toBeCloseTo(1, 5)
    expect(k.gainedCount).toBe(2)
    expect(k.lostCount).toBe(1)
    expect(k.rehireSharePct).toBeCloseTo(100, 1)
  })
})

describe('trendSeries', () => {
  it('buckets 12 months of gained/lost years with a net = gained - lost', () => {
    const gained = [{ id: 'a', name: '', code: null, hireDate: '2026-07-01', isRehire: false, detachmentId: null, detachment: '', ewYears: 2, outsideYears: 0, totalYears: 2 }]
    const lost = [{ id: 'c', name: '', code: null, exitDate: '2026-07-15', reason: 'resigned', detachmentId: null, detachment: '', tenureAtExitYears: 1, totalYearsLost: 3 }]
    const series = trendSeries(gained, lost, TODAY)
    expect(series).toHaveLength(12)
    const jul = series.find(p => p.month === '2026-07')
    expect(jul?.gained).toBeCloseTo(2, 5)
    expect(jul?.lost).toBeCloseTo(3, 5)
    expect(jul?.net).toBeCloseTo(-1, 5)
  })

  it('does not drop a gained row on the first day of the oldest bucket month', () => {
    // Oldest bucket for TODAY='2026-07-21' is '2025-08' (see trailing12Months test below).
    // A hire on the very first day of that month must land in the '2025-08' bucket, not
    // be silently dropped by an off-by-one load window (Fix B).
    const gained = [{ id: 'z', name: '', code: null, hireDate: '2025-08-01', isRehire: false, detachmentId: null, detachment: '', ewYears: 1, outsideYears: 0, totalYears: 1 }]
    const series = trendSeries(gained, [], TODAY)
    const aug = series.find(p => p.month === '2025-08')
    expect(aug?.gained).toBeCloseTo(1, 5)
  })
})

describe('trailing12Months', () => {
  it('returns the 12 calendar months ending in today\'s month, oldest first', () => {
    expect(trailing12Months('2026-07-21')).toEqual([
      '2025-08', '2025-09', '2025-10', '2025-11', '2025-12',
      '2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07',
    ])
  })
})
