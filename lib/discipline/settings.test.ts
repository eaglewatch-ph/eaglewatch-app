import { describe, it, expect } from 'vitest'
import { parseAutonudgeEnabled, parseDayCount } from './settings'

describe('parseAutonudgeEnabled', () => {
  it("is true only for 'true'/'on'", () => {
    expect(parseAutonudgeEnabled('true')).toBe(true)
    expect(parseAutonudgeEnabled('on')).toBe(true)
    expect(parseAutonudgeEnabled('false')).toBe(false)
    expect(parseAutonudgeEnabled('')).toBe(false)
    expect(parseAutonudgeEnabled(null)).toBe(false)
    expect(parseAutonudgeEnabled(undefined)).toBe(false)
    expect(parseAutonudgeEnabled('1')).toBe(false)
  })
})

describe('parseDayCount', () => {
  it('clamps to 1–60, defaulting to the supplied fallback', () => {
    expect(parseDayCount('3', 3)).toBe(3)
    expect(parseDayCount('1', 3)).toBe(1)
    expect(parseDayCount('60', 3)).toBe(60)
    expect(parseDayCount('0', 3)).toBe(3)
    expect(parseDayCount('61', 3)).toBe(3)
    expect(parseDayCount('', 3)).toBe(3)
    expect(parseDayCount(null, 3)).toBe(3)
    expect(parseDayCount('abc', 3)).toBe(3)
    expect(parseDayCount('4.6', 3)).toBe(5)
  })
})
