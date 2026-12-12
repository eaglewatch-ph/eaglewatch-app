import { describe, it, expect } from 'vitest'
import { dayProgressForRows } from '@/lib/sa-payroll/queue-day-progress'

const row = (id: string, status = 'pending', s: string | null = '2026-05-01', e: string | null = '2026-05-16') => ({ id, queue_status: status, period_start: s, period_end: e })
const days = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `2026-05-${String(from + i).padStart(2, '0')}`)
describe('dayProgressForRows', () => {
  it('pending rows get mine/total (16 days for 1-16 May); other statuses are absent', () => {
    const m = dayProgressForRows([row('a'), row('b', 'approved'), row('c', 'draft')], new Map([['a', days(12)]]))
    expect(m.get('a')).toEqual({ mine: 12, total: 16 })
    expect(m.has('b')).toBe(false)
    expect(m.has('c')).toBe(false)
  })
  it('a pending row with no ticks counts 0; an unreadable count (null map) is unknown, never 0', () => {
    expect(dayProgressForRows([row('a')], new Map()).get('a')).toEqual({ mine: 0, total: 16 })
    expect(dayProgressForRows([row('a')], null).get('a')).toBeNull()
  })
  it('a row without a period is unknown', () => {
    expect(dayProgressForRows([row('a', 'pending', null, null)], new Map([['a', days(3)]])).get('a')).toBeNull()
  })
  it('counts DISTINCT tick dates inside the period only (a period edit can never show 17/16)', () => {
    const ticks = [...days(16), '2026-05-01', '2026-04-30', '2026-05-17']
    expect(dayProgressForRows([row('a')], new Map([['a', ticks]])).get('a')).toEqual({ mine: 16, total: 16 })
    expect(dayProgressForRows([row('a')], new Map([['a', ['2026-04-30', '2026-05-17']]])).get('a')).toEqual({ mine: 0, total: 16 })
  })
  it('the denominator is the real period length, not a fixed 15/16', () => {
    expect(dayProgressForRows([row('a', 'pending', '2026-05-16', '2026-05-31')], new Map()).get('a')).toEqual({ mine: 0, total: 16 })
    expect(dayProgressForRows([row('a', 'pending', '2026-06-01', '2026-06-15')], new Map()).get('a')).toEqual({ mine: 0, total: 15 })
    expect(dayProgressForRows([row('a', 'pending', '2026-06-16', '2026-06-30')], new Map()).get('a')).toEqual({ mine: 0, total: 15 })
    expect(dayProgressForRows([row('a', 'pending', '2026-02-16', '2026-02-28')], new Map()).get('a')).toEqual({ mine: 0, total: 13 })
  })
  it('an unusable or absurd period is unknown, never n/0 and never a throw', () => {
    expect(dayProgressForRows([row('a', 'pending', 'garbage', '2026-05-16')], new Map()).get('a')).toBeNull()
    expect(dayProgressForRows([row('a', 'pending', '2026-05-16', '2026-05-01')], new Map()).get('a')).toBeNull()
    expect(dayProgressForRows([row('a', 'pending', '1900-01-01', '2999-01-01')], new Map()).get('a')).toBeNull()
  })
})
