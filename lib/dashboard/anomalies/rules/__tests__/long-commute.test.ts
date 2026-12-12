import { describe, it, expect } from 'vitest'
import { isLongCommuteSite } from '../long-commute'
import { THRESHOLDS } from '../../thresholds'

describe('isLongCommuteSite', () => {
  it('flags a median over 2h with enough graded guards', () => {
    expect(isLongCommuteSite(121, THRESHOLDS.longCommuteMinGuards)).toBe(true)
  })
  it('does not flag at exactly the 2h boundary (band D is "<= 2 h" — fine)', () => {
    expect(isLongCommuteSite(120, THRESHOLDS.longCommuteMinGuards)).toBe(false)
  })
  it('never flags below the min-guard floor — one long-commute guard at a 2-man post is not a site problem', () => {
    expect(isLongCommuteSite(400, THRESHOLDS.longCommuteMinGuards - 1)).toBe(false)
  })
  it('null median (no graded minutes) never flags', () => {
    expect(isLongCommuteSite(null, 10)).toBe(false)
  })
})
