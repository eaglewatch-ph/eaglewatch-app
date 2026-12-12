import { describe, it, expect } from 'vitest'
import {
  isPermanentOutStatus,
  PERMANENT_OUT_STATUS_IN_LIST,
  EMPLOYEE_INACTIVE_STATUSES,
  EMPLOYEE_TRAINING_ONLY_STATUSES,
  EMPLOYEE_ACTIVE_WORKFORCE_STATUSES,
  EMPLOYEE_ON_DUTY_COUNTED_STATUSES,
  EMPLOYEE_ASSIGNABLE_STATUSES,
  EMPLOYEE_OUT_STATUSES,
  EMPLOYEE_OUT_GUARD_TRACKER_STATUSES,
} from './employee-statuses'

describe('isPermanentOutStatus', () => {
  it('is true for every terminal status', () => {
    for (const s of EMPLOYEE_INACTIVE_STATUSES) {
      expect(isPermanentOutStatus(s)).toBe(true)
    }
  })
  it('is false for active / out / null statuses', () => {
    expect(isPermanentOutStatus('on_duty')).toBe(false)
    expect(isPermanentOutStatus('on_vacation_leave')).toBe(false)
    expect(isPermanentOutStatus('awol_unverified')).toBe(false) // NOT permanent
    expect(isPermanentOutStatus(null)).toBe(false)
    expect(isPermanentOutStatus(undefined)).toBe(false)
    expect(isPermanentOutStatus('')).toBe(false)
  })
})

describe('PERMANENT_OUT_STATUS_IN_LIST', () => {
  it('is a PostgREST in-list of exactly the terminal statuses', () => {
    expect(PERMANENT_OUT_STATUS_IN_LIST).toBe(
      '(dismissed,backout,resigned,awol_permanent,deceased)',
    )
  })
})

describe('office_staff is training-only and non-operational', () => {
  it('is the sole training-only status', () => {
    expect([...EMPLOYEE_TRAINING_ONLY_STATUSES]).toEqual(['office_staff'])
  })
  it('is absent from every operational status set', () => {
    const sets = [
      EMPLOYEE_ACTIVE_WORKFORCE_STATUSES, EMPLOYEE_ON_DUTY_COUNTED_STATUSES,
      EMPLOYEE_ASSIGNABLE_STATUSES, EMPLOYEE_OUT_STATUSES,
      EMPLOYEE_OUT_GUARD_TRACKER_STATUSES, EMPLOYEE_INACTIVE_STATUSES,
    ]
    for (const s of sets) expect((s as readonly string[]).includes('office_staff')).toBe(false)
  })
})
