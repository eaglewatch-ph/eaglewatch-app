import { describe, it, expect } from 'vitest'
import {
  unionIntervals, intersectIntervals, subtractIntervals, totalMins,
  type Interval,
} from '@/lib/sa-payroll/intervals'

const iv = (start: number, end: number): Interval => ({ start, end })
const M = 60_000 // 1 minute in ms

describe('unionIntervals', () => {
  it('merges overlapping intervals', () => {
    expect(unionIntervals([iv(0, 10 * M), iv(5 * M, 20 * M)])).toEqual([iv(0, 20 * M)])
  })
  it('merges touching intervals', () => {
    expect(unionIntervals([iv(0, 10 * M), iv(10 * M, 20 * M)])).toEqual([iv(0, 20 * M)])
  })
  it('keeps disjoint intervals separate and sorted', () => {
    expect(unionIntervals([iv(30 * M, 40 * M), iv(0, 10 * M)])).toEqual([iv(0, 10 * M), iv(30 * M, 40 * M)])
  })
  it('drops empty/invalid intervals', () => {
    expect(unionIntervals([iv(5 * M, 5 * M), iv(9 * M, 3 * M)])).toEqual([])
  })
})

describe('intersectIntervals', () => {
  it('intersects two sets', () => {
    expect(intersectIntervals([iv(0, 60 * M)], [iv(30 * M, 90 * M)])).toEqual([iv(30 * M, 60 * M)])
  })
  it('returns empty when disjoint', () => {
    expect(intersectIntervals([iv(0, 10 * M)], [iv(20 * M, 30 * M)])).toEqual([])
  })
  it('handles multi-piece overlaps', () => {
    expect(intersectIntervals(
      [iv(0, 100 * M)],
      [iv(10 * M, 20 * M), iv(50 * M, 60 * M)],
    )).toEqual([iv(10 * M, 20 * M), iv(50 * M, 60 * M)])
  })
})

describe('subtractIntervals', () => {
  it('punches a hole in the middle', () => {
    expect(subtractIntervals([iv(0, 100 * M)], [iv(40 * M, 60 * M)]))
      .toEqual([iv(0, 40 * M), iv(60 * M, 100 * M)])
  })
  it('clips the edges', () => {
    expect(subtractIntervals([iv(10 * M, 90 * M)], [iv(0, 20 * M), iv(80 * M, 100 * M)]))
      .toEqual([iv(20 * M, 80 * M)])
  })
  it('removes everything when covered', () => {
    expect(subtractIntervals([iv(10 * M, 20 * M)], [iv(0, 30 * M)])).toEqual([])
  })
  it('no-op when remove set is empty', () => {
    expect(subtractIntervals([iv(0, 10 * M)], [])).toEqual([iv(0, 10 * M)])
  })
})

describe('totalMins', () => {
  it('sums exact minutes over the union (no double count)', () => {
    expect(totalMins([iv(0, 10 * M), iv(5 * M, 20 * M)])).toBe(20)
  })
  it('rounds sub-minute remainders once at the end', () => {
    expect(totalMins([iv(0, 90_000)])).toBe(2) // 1.5 min → 2
  })
  it('empty → 0', () => {
    expect(totalMins([])).toBe(0)
  })
})
