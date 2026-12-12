import { describe, it, expect } from 'vitest'
import { chartScale, lineScale } from './pdf-charts'

describe('chartScale', () => {
  it('maps the max to the top and zero to the baseline, ignoring gaps', () => {
    const s = chartScale([0, null, 4], 100)
    expect(s.max).toBe(4)
    expect(s.y(4)).toBe(0)
    expect(s.y(0)).toBe(100)
    expect(s.y(2)).toBe(50)
    expect(s.ticks).toEqual([0, 2, 4])
  })

  it('all-null and all-zero input keep max 1 (no divide by zero)', () => {
    for (const vals of [[null, null], [0, 0], []] as Array<Array<number | null>>) {
      const s = chartScale(vals, 80)
      expect(s.max).toBe(1)
      expect(Number.isFinite(s.y(0))).toBe(true)
      expect(s.ticks).toEqual([0, 1])
    }
  })

  it('rounds a fractional top up to an integer axis', () => {
    expect(chartScale([3.2], 100).max).toBe(4)
  })
})

describe('lineScale', () => {
  it('pads a stock series so a small move is visible, and stays finite with no data', () => {
    const s = lineScale([1800, 1830, null], 100)
    expect(s.min).toBeLessThan(1800)
    expect(s.max).toBeGreaterThan(1830)
    expect(s.y(s.max)).toBe(0)
    expect(s.y(s.min)).toBe(100)
    expect(lineScale([null], 100).max).toBe(1)
  })
})
