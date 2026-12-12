// lib/experience/intervals.test.ts
import { describe, it, expect } from 'vitest'
import { daysBetween, mergeIntervals, sumMergedDays } from './intervals'

describe('daysBetween', () => {
  it('counts calendar days between two YYYY-MM-DD strings', () => {
    expect(daysBetween('2026-01-01', '2026-01-31')).toBe(30)
  })
  it('is 0 for the same day', () => {
    expect(daysBetween('2026-01-01', '2026-01-01')).toBe(0)
  })
  it('clamps negatives to 0', () => {
    expect(daysBetween('2026-02-01', '2026-01-01')).toBe(0)
  })
  it('spans a leap day correctly', () => {
    expect(daysBetween('2024-02-28', '2024-03-01')).toBe(2)
  })
})

describe('mergeIntervals', () => {
  it('merges overlapping intervals into one', () => {
    expect(mergeIntervals([
      { start: '2020-01-01', end: '2021-01-01' },
      { start: '2020-06-01', end: '2022-01-01' },
    ])).toEqual([{ start: '2020-01-01', end: '2022-01-01' }])
  })
  it('keeps disjoint intervals separate', () => {
    expect(mergeIntervals([
      { start: '2020-01-01', end: '2020-06-01' },
      { start: '2021-01-01', end: '2021-06-01' },
    ])).toEqual([
      { start: '2020-01-01', end: '2020-06-01' },
      { start: '2021-01-01', end: '2021-06-01' },
    ])
  })
  it('merges adjacent (touching) intervals', () => {
    expect(mergeIntervals([
      { start: '2020-01-01', end: '2020-06-01' },
      { start: '2020-06-01', end: '2020-12-01' },
    ])).toEqual([{ start: '2020-01-01', end: '2020-12-01' }])
  })
  it('sorts before merging (unordered input)', () => {
    expect(mergeIntervals([
      { start: '2021-01-01', end: '2021-06-01' },
      { start: '2020-01-01', end: '2020-06-01' },
    ])).toEqual([
      { start: '2020-01-01', end: '2020-06-01' },
      { start: '2021-01-01', end: '2021-06-01' },
    ])
  })
  it('returns [] for empty input', () => {
    expect(mergeIntervals([])).toEqual([])
  })
})

describe('sumMergedDays', () => {
  it('sums merged intervals without double-counting overlap', () => {
    // [2020-01-01,2021-01-01] and [2020-06-01,2022-01-01] merge to 731 days (2 yrs incl leap).
    expect(sumMergedDays([
      { start: '2020-01-01', end: '2021-01-01' },
      { start: '2020-06-01', end: '2022-01-01' },
    ])).toBe(daysBetween('2020-01-01', '2022-01-01'))
  })
  it('adds disjoint spans', () => {
    expect(sumMergedDays([
      { start: '2020-01-01', end: '2020-01-11' },
      { start: '2021-01-01', end: '2021-01-06' },
    ])).toBe(15)
  })
  it('is 0 for empty input', () => {
    expect(sumMergedDays([])).toBe(0)
  })
})
