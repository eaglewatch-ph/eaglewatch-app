import { describe, it, expect } from 'vitest'
import { priorStatusForApproval } from '@/lib/movements/status-transitions'

describe('priorStatusForApproval — RBTD approval prior-status snapshot', () => {
  it('prefers the RBTD form leave type when present', () => {
    expect(priorStatusForApproval({ rbtd_leave_type: 'on_sick_leave', employee_status: 'on_leave' }))
      .toBe('on_sick_leave')
  })
  it('falls back to the guard current employee status when leave type is missing', () => {
    expect(priorStatusForApproval({ rbtd_leave_type: null, employee_status: 'on_sick_leave' }))
      .toBe('on_sick_leave')
  })
  it('returns null when nothing is known', () => {
    expect(priorStatusForApproval({ rbtd_leave_type: null, employee_status: null })).toBeNull()
  })
})
