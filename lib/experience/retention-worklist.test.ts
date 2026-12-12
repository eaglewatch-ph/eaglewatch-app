import { describe, it, expect } from 'vitest'
import {
  CHECK_IN_CRITICAL_DAYS,
  currentStintStart, daysOnPost, isInFirst90, retentionKpis, sortWorklistRows, watchWindowFor,
  type RetentionGuardRow, type StintEpisode,
} from './retention-worklist'

const TODAY = '2026-08-12'

function ep(over: Partial<StintEpisode>): StintEpisode {
  return {
    employee_id: 'g1', start_date: '2026-07-01', end_date: null,
    exit_reason: null, source: 'manual', ...over,
  }
}

function row(over: Partial<RetentionGuardRow>): RetentionGuardRow {
  return {
    id: over.id ?? 'g1', name: 'Guard', code: null, status: 'on_duty',
    hireDate: '2026-07-01', daysOnPost: 10, window: 'Days 0–14',
    critical: true, detachmentId: 'det-a', detachment: 'Det A', client: null,
    highChurn: false, supervisors: [], ...over,
  }
}

describe('currentStintStart', () => {
  it('returns null with no episodes', () => {
    expect(currentStintStart([], TODAY)).toBeNull()
  })

  it('returns the single open episode start on a first stint', () => {
    expect(currentStintStart([ep({})], TODAY)).toBe('2026-07-01')
  })

  it('anchors a mid-stint transfer at the STINT start, not the transfer', () => {
    // Hired 2024, transferred to a new site last week — no terminal exit
    // between, so the current stint began in 2024 (NOT inside 90 days).
    const eps = [
      ep({ start_date: '2024-03-01', end_date: '2026-08-05' }),
      ep({ start_date: '2026-08-05' }),
    ]
    expect(currentStintStart(eps, TODAY)).toBe('2024-03-01')
  })

  it('starts a new stint after a terminal exit (rehire)', () => {
    const eps = [
      ep({ start_date: '2024-03-01', end_date: '2025-01-10', exit_reason: 'awol_permanent' }),
      ep({ start_date: '2026-07-20' }),
    ]
    expect(currentStintStart(eps, TODAY)).toBe('2026-07-20')
  })

  it('folds a post-rehire transfer back to the rehire date', () => {
    const eps = [
      ep({ start_date: '2023-01-01', end_date: '2025-12-31', exit_reason: 'resigned' }),
      ep({ start_date: '2026-06-01', end_date: '2026-07-15' }),
      ep({ start_date: '2026-07-15' }),
    ]
    expect(currentStintStart(eps, TODAY)).toBe('2026-06-01')
  })

  it('ignores backfill_201 paper history', () => {
    const eps = [
      ep({ start_date: '2020-01-01', end_date: '2021-01-01', source: 'backfill_201' }),
      ep({ start_date: '2026-07-01' }),
    ]
    expect(currentStintStart(eps, TODAY)).toBe('2026-07-01')
  })

  it('ignores future-dated and null starts', () => {
    const eps = [
      ep({ start_date: null }),
      ep({ start_date: '2026-09-01' }),
      ep({ start_date: '2026-07-10' }),
    ]
    expect(currentStintStart(eps, TODAY)).toBe('2026-07-10')
  })

  it('does not hand back an ended one-day stint (start == terminal end)', () => {
    // Strictly-after rule: the day-0 AWOL's own start must not survive as
    // the "current" stint start.
    const eps = [ep({ start_date: '2026-06-01', end_date: '2026-06-01', exit_reason: 'awol_permanent' })]
    expect(currentStintStart(eps, TODAY)).toBeNull()
  })

  it('ignores a FUTURE-dated terminal end (typo) instead of unplacing the guard', () => {
    // A mis-keyed exit date in the future would otherwise make every real
    // past start read as `<= lastTerminalEnd` and return null.
    const eps = [
      ep({ start_date: '2024-01-01', end_date: '2027-01-10', exit_reason: 'resigned' }),
      ep({ start_date: '2026-08-02' }),
    ]
    expect(currentStintStart(eps, TODAY)).toBe('2024-01-01')
  })

  it('ignores a terminal exit with no end date when anchoring', () => {
    // An undated terminal exit can't order against starts — the earliest
    // dated start still wins rather than everything going unplaceable.
    const eps = [
      ep({ start_date: '2026-05-01', end_date: null, exit_reason: 'resigned' }),
      ep({ start_date: '2026-07-01' }),
    ]
    expect(currentStintStart(eps, TODAY)).toBe('2026-05-01')
  })

  it('ignores a NON-terminal exit_reason end as a stint boundary', () => {
    const eps = [
      ep({ start_date: '2026-05-01', end_date: '2026-06-01', exit_reason: 'transferred' }),
      ep({ start_date: '2026-06-01' }),
    ]
    expect(currentStintStart(eps, TODAY)).toBe('2026-05-01')
  })
})

describe('daysOnPost / isInFirst90 / watchWindowFor', () => {
  it('is 0 on the hire date and counts whole days', () => {
    expect(daysOnPost(TODAY, TODAY)).toBe(0)
    expect(daysOnPost('2026-08-01', TODAY)).toBe(11)
    expect(daysOnPost('2026-05-14', TODAY)).toBe(90)
  })

  it('is negative for a future-dated start', () => {
    expect(daysOnPost('2026-08-20', TODAY)).toBeLessThan(0)
    expect(isInFirst90(-8)).toBe(false)
  })

  it('bounds the first 90 days as day 0–89', () => {
    expect(isInFirst90(0)).toBe(true)
    expect(isInFirst90(89)).toBe(true)
    expect(isInFirst90(90)).toBe(false)
  })

  it('maps days onto the shared AWOL timing buckets', () => {
    expect(watchWindowFor(0)?.key).toBe('d0_14')
    expect(watchWindowFor(14)?.key).toBe('d0_14')
    expect(watchWindowFor(15)?.key).toBe('d15_29')
    expect(watchWindowFor(29)?.key).toBe('d15_29')
    expect(watchWindowFor(30)?.key).toBe('d30_59')
    expect(watchWindowFor(60)?.key).toBe('d60_89')
    expect(watchWindowFor(89)?.key).toBe('d60_89')
    expect(watchWindowFor(90)).toBeNull()
    expect(watchWindowFor(-1)).toBeNull()
  })

  it('keeps the critical boundary on the 30-day bucket edge', () => {
    // The flag and the buckets must agree: day 29 is critical AND in d15_29;
    // day 30 is neither.
    expect(CHECK_IN_CRITICAL_DAYS).toBe(30)
    expect(watchWindowFor(CHECK_IN_CRITICAL_DAYS - 1)?.key).toBe('d15_29')
    expect(watchWindowFor(CHECK_IN_CRITICAL_DAYS)?.key).toBe('d30_59')
  })
})

describe('sortWorklistRows / retentionKpis', () => {
  it('sorts by days ascending (newest hire = highest risk first), then name', () => {
    const rows = [
      row({ id: 'a', name: 'Zeta', daysOnPost: 40 }),
      row({ id: 'b', name: 'Alpha', daysOnPost: 3 }),
      row({ id: 'c', name: 'Beta', daysOnPost: 3 }),
    ]
    expect(sortWorklistRows(rows).map(r => r.id)).toEqual(['b', 'c', 'a'])
  })

  it('splits KPI counts by high-churn membership and the critical window', () => {
    const rows = [
      row({ id: 'a', highChurn: true, critical: true }),
      row({ id: 'b', highChurn: true, critical: false }),
      row({ id: 'c', highChurn: false, critical: true }),
    ]
    expect(retentionKpis(rows)).toEqual({
      onWatch: 2, critical: 1, companyWide: 3, companyWideCritical: 2,
    })
  })
})
