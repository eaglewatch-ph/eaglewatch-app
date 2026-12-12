import { describe, it, expect } from 'vitest'
import { chunkGuardsForDdo, ddoSeqNo, ddoCoversToday, monthToPeriod, ddoDesignationRank } from '@/lib/ddo/format'

describe('chunkGuardsForDdo', () => {
  it('returns [] for empty input', () => { expect(chunkGuardsForDdo([])).toEqual([]) })
  it('one chunk when under perPage', () => {
    expect(chunkGuardsForDdo([1, 2, 3], 33)).toEqual([[1, 2, 3]])
  })
  it('splits on exact multiples', () => {
    const rows = Array.from({ length: 66 }, (_, i) => i)
    const chunks = chunkGuardsForDdo(rows, 33)
    expect(chunks).toHaveLength(2)
    expect(chunks[0]).toHaveLength(33)
    expect(chunks[1]).toHaveLength(33)
  })
  it('handles a remainder', () => {
    const rows = Array.from({ length: 70 }, (_, i) => i)
    const chunks = chunkGuardsForDdo(rows, 33)
    expect(chunks.map((c) => c.length)).toEqual([33, 33, 4])
  })
  it('respects a custom perPage', () => {
    expect(chunkGuardsForDdo([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]])
  })
})

describe('ddoSeqNo', () => {
  it('formats {issuedDate}-{seq} with seq = count + 1', () => {
    expect(ddoSeqNo('2024-04-15', 0)).toBe('2024-04-15-1')
    expect(ddoSeqNo('2024-04-15', 2)).toBe('2024-04-15-3')
  })
})

describe('ddoCoversToday', () => {
  it('true when today is inside the window (inclusive)', () => {
    expect(ddoCoversToday('2024-04-01', '2024-04-30', '2024-04-15')).toBe(true)
    expect(ddoCoversToday('2024-04-01', '2024-04-30', '2024-04-01')).toBe(true)
    expect(ddoCoversToday('2024-04-01', '2024-04-30', '2024-04-30')).toBe(true)
  })
  it('false before the window', () => {
    expect(ddoCoversToday('2024-04-01', '2024-04-30', '2024-03-31')).toBe(false)
  })
  it('false after the window', () => {
    expect(ddoCoversToday('2024-04-01', '2024-04-30', '2024-05-01')).toBe(false)
  })
})

describe('monthToPeriod', () => {
  it('maps YYYY-MM to that calendar month', () => {
    expect(monthToPeriod('2024-04')).toEqual({
      start: '2024-04-01', end: '2024-04-30', label: 'April 01, 2024 to April 30, 2024',
    })
  })
  it('handles December (year boundary)', () => {
    const p = monthToPeriod('2024-12')
    expect(p.start).toBe('2024-12-01')
    expect(p.end).toBe('2024-12-31')
  })
  it('handles leap February', () => {
    expect(monthToPeriod('2024-02').end).toBe('2024-02-29')
  })
})

describe('ddoDesignationRank', () => {
  it('orders the supervisor cadre above guards', () => {
    expect(ddoDesignationRank('Detachment Commander')).toBe(0)
    expect(ddoDesignationRank('Assistant Detachment Commander')).toBe(1)
    expect(ddoDesignationRank('Supervisor')).toBe(2)
    expect(ddoDesignationRank('Supervisor Reliever')).toBe(3)
    expect(ddoDesignationRank('OIC')).toBe(4)
    expect(ddoDesignationRank('Officer-in-Charge')).toBe(4)
    expect(ddoDesignationRank('Guard')).toBe(99)
    expect(ddoDesignationRank('')).toBe(99)
  })
  it('is case-insensitive and applies assistant/reliever precedence', () => {
    expect(ddoDesignationRank('assistant detachment commander')).toBe(1)
    expect(ddoDesignationRank('SUPERVISOR RELIEVER')).toBe(3)
    expect(ddoDesignationRank('detachment commander')).toBe(0)
  })
})
