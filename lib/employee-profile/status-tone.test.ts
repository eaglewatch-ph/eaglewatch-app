import { describe, it, expect } from 'vitest'
import { statusTone } from './status-tone'
import {
  EMPLOYEE_IN_PROCESS_STATUSES,
  EMPLOYEE_II_ACTIVE_STATUSES,
  EMPLOYEE_III_TEMP_INACTIVE_STATUSES,
  EMPLOYEE_INACTIVE_STATUSES,
} from '@/lib/employee-statuses'
import { STATUS_PILL_TONES } from '@/components/admin/queue-page/tokens'

const ALL_STATUSES = [
  ...EMPLOYEE_IN_PROCESS_STATUSES,
  ...EMPLOYEE_II_ACTIVE_STATUSES,
  ...EMPLOYEE_III_TEMP_INACTIVE_STATUSES,
  ...EMPLOYEE_INACTIVE_STATUSES,
]

describe('statusTone', () => {
  it('maps every live employee status to a real StatusTone (no silent fallback)', () => {
    for (const s of ALL_STATUSES) {
      const tone = statusTone(s)
      expect(STATUS_PILL_TONES[tone], `status "${s}" must map to a valid tone`).toBeDefined()
    }
  })

  it('maps representative statuses to the expected tones', () => {
    expect(statusTone('on_duty')).toBe('approved')
    expect(statusTone('borrowed')).toBe('info')
    expect(statusTone('issued_assignment_order')).toBe('info')
    expect(statusTone('on_sick_leave')).toBe('pending')
    expect(statusTone('awol_unverified')).toBe('needs_review')
    expect(statusTone('awol_confirmed')).toBe('flagged')
    expect(statusTone('suspended')).toBe('flagged')
    expect(statusTone('reserve')).toBe('acknowledged')
    expect(statusTone('floating')).toBe('info')
    expect(statusTone('resigned')).toBe('cancelled')
    expect(statusTone('awol_permanent')).toBe('flagged')
  })

  it('falls back to cancelled for an unknown status', () => {
    expect(statusTone('something_new')).toBe('cancelled')
  })
})
