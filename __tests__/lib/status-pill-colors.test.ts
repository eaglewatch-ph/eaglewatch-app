import { describe, it, expect } from 'vitest'
import { STATUS_LABELS } from '@/lib/employees'
import { EMPLOYEE_STATUS_PILL, statusPillColors } from '@/lib/status-pill-colors'
import { EMPLOYEE_STATUS_TONE, employeeStatusTone } from '@/lib/employee-status-tone'

const FALLBACK = { bg: 'bg-gray-100', dot: 'bg-gray-400', text: 'text-gray-700' }

describe('status-pill-colors', () => {
  it('has a pill colour for every employee status (no silent gray fallback)', () => {
    const missing = Object.keys(STATUS_LABELS).filter((s) => !(s in EMPLOYEE_STATUS_PILL))
    expect(missing).toEqual([])
  })

  it('covers the movement-key aliases used by the roster + movement chip', () => {
    for (const k of ['back_out', 'resignation', 'dismissal', 'assignment_order', 'borrowed', 'on_duty_borrowed']) {
      expect(k in EMPLOYEE_STATUS_PILL, k).toBe(true)
    }
  })

  it('covers the guard-request types rendered on the Guard Request queue', () => {
    for (const k of ['vacation_leave', 'swap_day_off', 'consecutive_day_off', 'transfer']) {
      expect(k in EMPLOYEE_STATUS_PILL, k).toBe(true)
    }
  })

  it('returns a neutral fallback for null / unknown keys without throwing', () => {
    expect(statusPillColors(null)).toEqual(FALLBACK)
    expect(statusPillColors(undefined)).toEqual(FALLBACK)
    expect(statusPillColors('nonsense_key')).toEqual(FALLBACK)
  })

  it('every entry uses well-formed Tailwind bg/dot/text classes', () => {
    for (const [key, c] of Object.entries(EMPLOYEE_STATUS_PILL)) {
      expect(c.bg, `${key}.bg`).toMatch(/^bg-/)
      expect(c.dot, `${key}.dot`).toMatch(/^bg-/)
      expect(c.text, `${key}.text`).toMatch(/^text-/)
    }
  })
})

describe('employee-status-tone', () => {
  it('has an explicit tone for every status and pill key (a new status never renders grey by accident)', () => {
    const keys = new Set([...Object.keys(STATUS_LABELS), ...Object.keys(EMPLOYEE_STATUS_PILL)])
    expect([...keys].filter((k) => !(k in EMPLOYEE_STATUS_TONE))).toEqual([])
  })

  it('puts awol_confirmed, awol_notice_sent and awol_permanent on danger, and unknown keys on neutral', () => {
    for (const k of ['awol_confirmed', 'awol_notice_sent', 'awol_permanent']) expect(employeeStatusTone(k), k).toBe('danger')
    expect(employeeStatusTone('nonsense_key')).toBe('neutral')
    expect(employeeStatusTone(null)).toBe('neutral')
  })
})
