import { describe, it, expect } from 'vitest'
import { defaultMovementType } from '../default-type'

describe('defaultMovementType', () => {
  it('falls back to on_sick_leave for unknown/empty input', () => {
    expect(defaultMovementType(undefined)).toBe('on_sick_leave')
    expect(defaultMovementType('')).toBe('on_sick_leave')
    expect(defaultMovementType('not_a_real_type')).toBe('on_sick_leave')
  })
  it('passes through a valid prefill type', () => {
    expect(defaultMovementType('awol_confirmed')).toBe('awol_confirmed')
    expect(defaultMovementType('assignment_order')).toBe('assignment_order')
  })
  it('never returns a hidden non-filable type', () => {
    expect(defaultMovementType('awol_unverified')).toBe('on_sick_leave')
  })
  it('clamps an admin-only prefill to the fallback for supervisors', () => {
    // AO family + terminal/admin-only types are not supervisor-filable.
    for (const adminOnly of ['assignment_order', 'for_interview', 'resigned', 'dismissed', 'new_guard', 'on_vacation_leave']) {
      expect(defaultMovementType(adminOnly, 'supervisor')).toBe('on_sick_leave')
    }
    // admin (default) still passes them through
    expect(defaultMovementType('assignment_order', 'admin')).toBe('assignment_order')
    expect(defaultMovementType('resigned', 'admin')).toBe('resigned')
    expect(defaultMovementType('assignment_order')).toBe('assignment_order')
  })
  it('passes through a supervisor-filable prefill for supervisors', () => {
    expect(defaultMovementType('on_sick_leave', 'supervisor')).toBe('on_sick_leave')
    expect(defaultMovementType('request_back_to_duty', 'supervisor')).toBe('request_back_to_duty')
    expect(defaultMovementType('awol_confirmed', 'supervisor')).toBe('awol_confirmed')
  })
})
