import { describe, it, expect } from 'vitest'
import { STATUS_LABELS } from '@/lib/employees'
import {
  EMPLOYEE_STATUS_TONE,
  STATUS_TONE_DOT_CLASS,
  employeeStatusDotClass,
  employeeStatusTone,
} from '@/lib/employee-status-tone'

// Movement-key aliases and guard-request types that render through the same badge.
const ALIAS_KEYS = [
  'back_out', 'resignation', 'dismissal', 'assignment_order', 'borrowed', 'on_duty_borrowed',
  'vacation_leave', 'swap_day_off', 'consecutive_day_off', 'transfer',
]

describe('employee-status-tone', () => {
  it('has an explicit tone for every status and alias key (a new status never renders grey by accident)', () => {
    const keys = new Set([...Object.keys(STATUS_LABELS), ...ALIAS_KEYS])
    expect([...keys].filter((k) => !(k in EMPLOYEE_STATUS_TONE))).toEqual([])
  })

  it('puts awol_confirmed, awol_notice_sent and awol_permanent on danger, and unknown keys on neutral', () => {
    for (const k of ['awol_confirmed', 'awol_notice_sent', 'awol_permanent']) expect(employeeStatusTone(k), k).toBe('danger')
    expect(employeeStatusTone('nonsense_key')).toBe('neutral')
    expect(employeeStatusTone(null)).toBe('neutral')
  })

  it('gives dots and swatches the solid fill of the same tone the badge uses (one status, one colour)', () => {
    for (const [key, tone] of Object.entries(EMPLOYEE_STATUS_TONE)) {
      expect(employeeStatusDotClass(key), key).toBe(STATUS_TONE_DOT_CLASS[tone])
    }
    expect(employeeStatusDotClass(null)).toBe(STATUS_TONE_DOT_CLASS.neutral)
    // One dot colour per tone: two tones sharing a fill would let two statuses read as one.
    const fills = Object.values(STATUS_TONE_DOT_CLASS)
    expect(new Set(fills).size).toBe(fills.length)
    for (const f of fills) expect(f).toMatch(/^bg-/)
  })

  it('pins each tone to its literal fill and spot-checks key statuses (a swapped pair of fills fails)', () => {
    expect(STATUS_TONE_DOT_CLASS).toEqual({
      success: 'bg-success-solid',
      warning: 'bg-warning-icon',
      danger: 'bg-danger-fg',
      info: 'bg-info-fg',
      neutral: 'bg-muted-foreground',
    })
    expect(employeeStatusDotClass('on_duty')).toBe('bg-success-solid')
    expect(employeeStatusDotClass('awol_confirmed')).toBe('bg-danger-fg')
  })
})
