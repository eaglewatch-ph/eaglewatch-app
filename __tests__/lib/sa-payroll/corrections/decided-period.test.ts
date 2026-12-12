import { describe, it, expect } from 'vitest'
import { periodIdForInstant } from '@/lib/sa-payroll/corrections/decided-period'

const P = [
  { id: 'p-oct2', period_code: '1026', start_date: '2026-10-16', end_date: '2026-10-31' },
  { id: 'p-oct1', period_code: '1026a', start_date: '2026-10-01', end_date: '2026-10-15' },
  { id: 'p-sep2', period_code: '0926', start_date: '2026-09-16', end_date: '2026-09-30' },
]

describe('periodIdForInstant', () => {
  it('picks the period whose own dates hold the PHT day', () => {
    expect(periodIdForInstant(P, '2026-09-20T02:00:00.000Z')).toBe('p-sep2')
  })
  it('uses the PHT day, not the UTC day (2026-10-15 20:00Z is 10-16 04:00 in Manila)', () => {
    expect(periodIdForInstant(P, '2026-10-15T20:00:00.000Z')).toBe('p-oct2')
  })
  it('a sound-off just outside every period it touches falls back to the first affected window', () => {
    // 2026-10-31 20:00Z = 11-01 04:00 PHT: no November period in the list, but the Oct 16-31 padded window still holds it
    expect(periodIdForInstant(P, '2026-10-31T20:00:00.000Z')).toBe('p-oct2')
  })
  it('null when no period is affected, or the instant is blank / unparseable', () => {
    expect(periodIdForInstant(P, '2025-01-05T02:00:00.000Z')).toBeNull()
    expect(periodIdForInstant(P, '')).toBeNull()
    expect(periodIdForInstant(P, 'nope')).toBeNull()
  })
})
