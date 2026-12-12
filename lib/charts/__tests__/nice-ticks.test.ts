import { describe, it, expect } from 'vitest'
import { niceYTicks, formatAxisTick, axisLabelWidth } from '../nice-ticks'

const labels = (min: number, max: number, opts?: { integer?: boolean }) => {
  const { ticks, step } = niceYTicks(min, max, opts)
  return ticks.map((t) => formatAxisTick(t, step))
}

describe('niceYTicks + formatAxisTick', () => {
  it('close thousands (1,774–1,840) get distinct grouped labels, not "2k 2k"', () => {
    const r = niceYTicks(1774, 1840, { integer: true })
    expect(r.step).toBe(20)
    expect(r.domain).toEqual([1760, 1840])
    expect(labels(1774, 1840, { integer: true })).toEqual(['1,760', '1,780', '1,800', '1,820', '1,840'])
  })
  it('0–2,000 uses full grouped numbers (step < 1,000)', () => {
    expect(labels(0, 2000)).toEqual(['0', '500', '1,000', '1,500', '2,000'])
  })
  it('0–150,000 uses k with no decimals', () => {
    expect(labels(0, 150000)).toEqual(['0', '50k', '100k', '150k'])
  })
  it('a 2,500 step keeps the one decimal it needs', () => {
    expect(labels(0, 10000)).toEqual(['0', '2.5k', '5k', '7.5k', '10k'])
  })
  it('fractional relievers (32.2–33.6) keep needed decimals', () => {
    const r = niceYTicks(32.2, 33.6)
    expect(r.step).toBe(0.5)
    expect(labels(32.2, 33.6)).toEqual(['32', '32.5', '33', '33.5', '34'])
  })
  it('constant series is padded ±1 and never inverted', () => {
    const r = niceYTicks(160, 160, { integer: true })
    expect(r.domain[0]).toBeLessThan(160)
    expect(r.domain[1]).toBeGreaterThan(160)
    expect(r.ticks).toContain(160)
  })
  it('integer series never gets fractional ticks', () => {
    const r = niceYTicks(0, 1, { integer: true })
    expect(r.ticks.every((t) => Number.isInteger(t))).toBe(true)
    expect(r.step).toBe(1)
  })
  it.each([
    [0, 10],
    [0, 9],
    [3, 13],
  ])('integer series %i–%i never uses the 2.5 bucket: integer ticks and step', (lo, hi) => {
    const r = niceYTicks(lo, hi, { integer: true })
    expect(Number.isInteger(r.step)).toBe(true)
    expect(r.ticks.every((t) => Number.isInteger(t))).toBe(true)
    expect(r.domain[0]).toBeLessThanOrEqual(lo)
    expect(r.domain[1]).toBeGreaterThanOrEqual(hi)
  })
  it('non-finite input degrades to [0,1]', () => {
    expect(niceYTicks(Number.NaN, Number.NaN).domain).toEqual([0, 1])
  })
  it('swapped min/max is normalised', () => {
    expect(niceYTicks(10, 0).domain).toEqual([0, 10])
  })
})

describe('axisLabelWidth', () => {
  it('grows with the longest label and caps at 56', () => {
    expect(axisLabelWidth(['0', '5'])).toBe(28)
    expect(axisLabelWidth(['1,780'])).toBeGreaterThanOrEqual(36)
    expect(axisLabelWidth(['123,456,789'])).toBe(56)
  })
})
