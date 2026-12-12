import { describe, it, expect } from 'vitest'
import {
  countRbtdViolations,
  requiredThirdDayUpdates,
  isComplianceScreeningRequired,
  mapLeaveTypeForCompliance,
} from '@/lib/leave/compliance'

describe('requiredThirdDayUpdates', () => {
  it('returns 0 for durations under 3 days', () => {
    expect(requiredThirdDayUpdates(0)).toBe(0)
    expect(requiredThirdDayUpdates(1)).toBe(0)
    expect(requiredThirdDayUpdates(2)).toBe(0)
  })
  it('returns floor(days/3) for 3+ days', () => {
    expect(requiredThirdDayUpdates(3)).toBe(1)
    expect(requiredThirdDayUpdates(5)).toBe(1)
    expect(requiredThirdDayUpdates(6)).toBe(2)
    expect(requiredThirdDayUpdates(8)).toBe(2)
    expect(requiredThirdDayUpdates(9)).toBe(3)
    expect(requiredThirdDayUpdates(30)).toBe(10)
  })
})

describe('isComplianceScreeningRequired', () => {
  it('true for SL/EL/Pat/Mat', () => {
    expect(isComplianceScreeningRequired('sick')).toBe(true)
    expect(isComplianceScreeningRequired('emergency')).toBe(true)
    expect(isComplianceScreeningRequired('paternity')).toBe(true)
    expect(isComplianceScreeningRequired('maternity')).toBe(true)
  })
  it('false for everything else', () => {
    expect(isComplianceScreeningRequired('vacation')).toBe(false)
    expect(isComplianceScreeningRequired('awol')).toBe(false)
    expect(isComplianceScreeningRequired('suspension')).toBe(false)
    expect(isComplianceScreeningRequired(null)).toBe(false)
    expect(isComplianceScreeningRequired(undefined)).toBe(false)
  })
})

describe('mapLeaveTypeForCompliance', () => {
  it('maps on_*_leave movement types to compliance leave types', () => {
    expect(mapLeaveTypeForCompliance('on_sick_leave')).toBe('sick')
    expect(mapLeaveTypeForCompliance('on_emergency_leave')).toBe('emergency')
    expect(mapLeaveTypeForCompliance('on_paternity_leave')).toBe('paternity')
    expect(mapLeaveTypeForCompliance('on_maternity_leave')).toBe('maternity')
  })
  it('returns "other" for unknown / null / casing-mismatched types', () => {
    expect(mapLeaveTypeForCompliance('on_vacation_leave')).toBe('other')
    expect(mapLeaveTypeForCompliance('awol_confirmed')).toBe('other')
    expect(mapLeaveTypeForCompliance(null)).toBe('other')
    expect(mapLeaveTypeForCompliance(undefined)).toBe('other')
    expect(mapLeaveTypeForCompliance('ON_SICK_LEAVE')).toBe('other') // case-sensitive contract
  })
})

describe('countRbtdViolations', () => {
  const base = {
    textedSupv: true,
    calledSupv: true,
    thirdDayActualCount: 99,
    leaveDurationDays: 5,
    leaveType: 'sick' as const,
    proofPresented: true,
  }

  it('returns 0 when all criteria met (SL)', () => {
    expect(countRbtdViolations(base)).toBe(0)
  })

  it('counts +1 per missing text/call/proof', () => {
    expect(countRbtdViolations({ ...base, textedSupv: false })).toBe(1)
    expect(countRbtdViolations({ ...base, calledSupv: false })).toBe(1)
    expect(countRbtdViolations({ ...base, proofPresented: false })).toBe(1)
    expect(countRbtdViolations({
      ...base, textedSupv: false, calledSupv: false, proofPresented: false,
    })).toBe(3)
  })

  it('counts 3rd-day shortfall as 1 violation regardless of how many short', () => {
    expect(countRbtdViolations({
      ...base, leaveDurationDays: 30, thirdDayActualCount: 0,
    })).toBe(1)
    expect(countRbtdViolations({
      ...base, leaveDurationDays: 30, thirdDayActualCount: 9,
    })).toBe(1)
    expect(countRbtdViolations({
      ...base, leaveDurationDays: 30, thirdDayActualCount: 10,
    })).toBe(0)
  })

  it('skips 3rd-day rule for Pat/Mat', () => {
    expect(countRbtdViolations({
      ...base, leaveType: 'paternity', leaveDurationDays: 30, thirdDayActualCount: 0,
    })).toBe(0)
    expect(countRbtdViolations({
      ...base, leaveType: 'maternity', leaveDurationDays: 30, thirdDayActualCount: 0,
    })).toBe(0)
  })

  it('skips 3rd-day rule for SL/EL under 3 days', () => {
    expect(countRbtdViolations({
      ...base, leaveDurationDays: 2, thirdDayActualCount: 0,
    })).toBe(0)
  })

  it('caps at 4 (one per criterion)', () => {
    expect(countRbtdViolations({
      textedSupv: false, calledSupv: false,
      thirdDayActualCount: 0, leaveDurationDays: 30, leaveType: 'sick',
      proofPresented: false,
    })).toBe(4)
  })

  it('treats unknown leaveType as not-3rd-day-checked', () => {
    expect(countRbtdViolations({
      ...base, leaveType: 'other', leaveDurationDays: 30, thirdDayActualCount: 0,
    })).toBe(0)
  })
})
