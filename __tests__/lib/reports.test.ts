import { describe, it, expect } from 'vitest'
import { findActiveBatch } from '@/lib/reports'
import type { PayrollBatch } from '@/types/master-lists'

const makeBatch = (
  batch_number: number,
  start_day: number,
  end_day: number,
  active = true
): PayrollBatch => ({
  id: `b${batch_number}`,
  batch_number,
  start_day,
  end_day,
  receive_hours_day: end_day + 1,
  release_pay_day: end_day + 4,
  active,
  created_at: '2026-01-01T00:00:00Z',
})

describe('findActiveBatch', () => {
  it('returns batch when day-of-month falls within same-month window', () => {
    const batch = makeBatch(1, 1, 15)
    expect(findActiveBatch([batch], new Date('2026-04-10'))).toEqual(batch)
  })

  it('returns null when day-of-month falls outside window', () => {
    const batch = makeBatch(1, 1, 15)
    expect(findActiveBatch([batch], new Date('2026-04-20'))).toBeNull()
  })

  it('handles wrapped windows (end_day < start_day)', () => {
    const batch = makeBatch(15, 29, 3)
    // day 30 is in the window (>= 29)
    expect(findActiveBatch([batch], new Date('2026-04-30'))).toEqual(batch)
    // day 2 is in the window (<= 3)
    expect(findActiveBatch([batch], new Date('2026-05-02'))).toEqual(batch)
    // day 10 is NOT in the window
    expect(findActiveBatch([batch], new Date('2026-05-10'))).toBeNull()
  })

  it('skips inactive batches', () => {
    const batch = makeBatch(1, 1, 15, false)
    expect(findActiveBatch([batch], new Date('2026-04-10'))).toBeNull()
  })

  it('returns null for empty array', () => {
    expect(findActiveBatch([], new Date())).toBeNull()
  })
})
