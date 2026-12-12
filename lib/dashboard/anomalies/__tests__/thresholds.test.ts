import { describe, it, expect } from 'vitest'
import { THRESHOLDS, severityForManhourPct, withinAssessmentWindow } from '../thresholds'

describe('anomaly thresholds', () => {
  it('carries the owner-set values', () => {
    expect(THRESHOLDS.requestOverdueDays).toBe(3)
    expect(THRESHOLDS.requestNearDeadlineHours).toBe(24)
    expect(THRESHOLDS.fatigueDays).toBe(14)
    expect(THRESHOLDS.violationBacklogDays).toBe(7)
    expect(THRESHOLDS.stalledDisciplineDays).toBe(2)
  })
  it('carries soundoff-scoping constants', () => {
    expect(THRESHOLDS.soundoffHistoryDays).toBe(7)
    expect(THRESHOLDS.assessAfterHourPHT).toBe(9)
    expect(THRESHOLDS.assessBeforeHourPHT).toBe(22)
  })
  it('manhour severity escalates by absolute pct deviation', () => {
    expect(severityForManhourPct(5)).toBe('ok')
    expect(severityForManhourPct(20)).toBe('warn')
    expect(severityForManhourPct(-20)).toBe('warn')
    expect(severityForManhourPct(40)).toBe('danger')
  })
})

describe('withinAssessmentWindow', () => {
  it('returns false before the window opens (hour 8)', () => {
    expect(withinAssessmentWindow(8)).toBe(false)
  })
  it('returns true at the opening boundary (hour 9)', () => {
    expect(withinAssessmentWindow(9)).toBe(true)
  })
  it('returns true mid-window (hour 14)', () => {
    expect(withinAssessmentWindow(14)).toBe(true)
  })
  it('returns false at the closing boundary (hour 22)', () => {
    expect(withinAssessmentWindow(22)).toBe(false)
  })
})
