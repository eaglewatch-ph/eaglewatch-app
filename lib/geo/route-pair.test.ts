import { describe, it, expect } from 'vitest'
import { routePairKey } from './route-pair'

describe('routePairKey', () => {
  it('rounds to 4 decimal places and joins with > separator', () => {
    expect(routePairKey(14.55678921, 121.02345678, 14.6, 121.1))
      .toBe('14.5568,121.0235>14.6000,121.1000')
  })
  it('is stable against float jitter below ~11m', () => {
    expect(routePairKey(14.55680001, 121.02349999, 14.6, 121.1))
      .toBe(routePairKey(14.5568, 121.0235, 14.6, 121.1))
  })
  it('is direction-sensitive (home→site ≠ site→home)', () => {
    expect(routePairKey(1, 2, 3, 4)).not.toBe(routePairKey(3, 4, 1, 2))
  })
  it('returns null when any coordinate is missing or non-finite', () => {
    expect(routePairKey(null, 2, 3, 4)).toBeNull()
    expect(routePairKey(1, 2, NaN, 4)).toBeNull()
    expect(routePairKey(1, 2, 3, undefined)).toBeNull()
  })
})
