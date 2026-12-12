import { describe, it, expect } from 'vitest'
import { defaultPromiseDate, promiseBounds, promiseDateProblem } from '../promise-dates'

describe('promise date rules', () => {
  it('defaults to today + 7 and bounds today..today+30', () => {
    expect(defaultPromiseDate('2026-11-09')).toBe('2026-11-16')
    expect(promiseBounds('2026-11-09')).toEqual({ min: '2026-11-09', max: '2026-12-09' })
    expect(defaultPromiseDate('2026-12-28')).toBe('2027-01-04')   // across the year end
  })

  it.each([
    ['2026-11-09', null],            // today = "handing it in today"
    ['2026-11-16', null],
    ['2026-12-09', null],            // today + 30
    ['2026-12-10', 'too_far'],
    ['2026-11-08', 'past'],
    ['2026-02-30', 'format'],        // calendar-impossible day
    ['11/16/2026', 'format'],
    ['', 'format'],
  ])('%s -> %s', (d, expected) => {
    expect(promiseDateProblem(d, '2026-11-09')).toBe(expected)
  })

  it('judges against the server day it was given (PHT midnight: the day rolls, the window rolls with it)', () => {
    expect(promiseDateProblem('2026-11-09', '2026-11-09')).toBeNull()
    expect(promiseDateProblem('2026-11-09', '2026-11-10')).toBe('past')
    expect(promiseDateProblem('2026-12-10', '2026-11-10')).toBeNull()
  })

  it('rejects non-strings', () => {
    expect(promiseDateProblem(null, '2026-11-09')).toBe('format')
    expect(promiseDateProblem(20261110, '2026-11-09')).toBe('format')
  })
})
