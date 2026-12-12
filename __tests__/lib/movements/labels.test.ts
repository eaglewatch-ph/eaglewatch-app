import { describe, it, expect } from 'vitest'
import { formatMovementAsAwolUnverified } from '@/lib/movements/labels'

describe('formatMovementAsAwolUnverified', () => {
  it('maps leave types to "AWOL Unverified – From <short label>"', () => {
    expect(formatMovementAsAwolUnverified('on_vacation_leave')).toBe('AWOL Unverified – From Vacation Leave')
    expect(formatMovementAsAwolUnverified('on_sick_leave')).toBe('AWOL Unverified – From Sick Leave')
    expect(formatMovementAsAwolUnverified('on_emergency_leave')).toBe('AWOL Unverified – From Emergency Leave')
    expect(formatMovementAsAwolUnverified('on_201_completion_leave')).toBe('AWOL Unverified – From 201 Completion Leave')
  })

  it('uses bespoke labels for non-leave overdue source types', () => {
    expect(formatMovementAsAwolUnverified('under_investigation')).toBe('Overdue Investigation Return')
    expect(formatMovementAsAwolUnverified('on_duty_borrowed')).toBe('Overdue Borrowed Return')
  })

  it('falls back to MOVEMENT_LABEL for unrecognized source types', () => {
    // assignment_order isn't in the overdue leaf set in practice, but the
    // function is defensive — make sure it doesn't return an empty string.
    expect(formatMovementAsAwolUnverified('assignment_order')).toBe('AWOL Unverified – From Assignment Order')
  })

  it('falls back to the raw key when neither map nor MOVEMENT_LABEL has it', () => {
    expect(formatMovementAsAwolUnverified('totally_made_up_type')).toBe('AWOL Unverified – From totally_made_up_type')
  })
})
