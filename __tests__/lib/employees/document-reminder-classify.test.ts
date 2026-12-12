// __tests__/lib/employees/document-reminder-classify.test.ts
import { describe, it, expect } from 'vitest'
import { classifyReminders } from '@/lib/employees/document-reminder-sweep'

const today = '2026-06-01'

describe('classifyReminders', () => {
  it('emits one alert per newly-crossed tier with the right severity', () => {
    const out = classifyReminders([
      { id: 'r1', employee_id: 'e1', detachment_id: 'd1', expiry_date: '2026-06-20',
        reminded_thresholds: [], reminder_days: [60, 30, 7] },
    ], today)
    // 19 days out → crosses 60 + 30
    expect(out.map((a) => a.tier)).toEqual([60, 30])
    expect(out.every((a) => a.recordId === 'r1')).toBe(true)
    expect(out.find((a) => a.tier === 30)?.expired).toBe(false)
  })

  it('emits a single expired alert (tier -1) once lapsed', () => {
    const out = classifyReminders([
      { id: 'r2', employee_id: 'e2', detachment_id: null, expiry_date: '2026-05-20',
        reminded_thresholds: [60, 30, 7], reminder_days: [60, 30, 7] },
    ], today)
    expect(out).toHaveLength(1)
    expect(out[0].tier).toBe(-1)
    expect(out[0].expired).toBe(true)
  })

  it('emits nothing when already fired / far out', () => {
    const out = classifyReminders([
      { id: 'r3', employee_id: 'e3', detachment_id: 'd3', expiry_date: '2027-01-01',
        reminded_thresholds: [], reminder_days: [60, 30, 7] },
    ], today)
    expect(out).toEqual([])
  })
})
