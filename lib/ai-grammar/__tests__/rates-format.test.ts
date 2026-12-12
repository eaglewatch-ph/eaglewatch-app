import { describe, it, expect } from 'vitest'
import { rateCell, MIN_CHECKED_FOR_PERCENT } from '../rates-format'

describe('rateCell', () => {
  it('no checked UIRs ⇒ an em dash', () => { expect(rateCell(0, 0)).toBe('—') })
  it(`fewer than ${MIN_CHECKED_FOR_PERCENT} checked ⇒ counts, never a misleading percentage`, () => {
    expect(rateCell(1, 3)).toBe('1 of 3')
    expect(rateCell(0, 4)).toBe('0 of 4')
  })
  it('5 or more checked ⇒ a percentage (house format, non-breaking space)', () => {
    expect(rateCell(5, 10)).toBe('50.0\u00a0%')
    expect(rateCell(1, 5)).toBe('20.0\u00a0%')
  })
})
