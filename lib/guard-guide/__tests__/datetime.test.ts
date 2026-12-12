import { describe, expect, it } from 'vitest'
import { autofillValue, initialValues, parseTemplate } from '../template-engine'

// PHT is UTC+8 with no daylight saving. These instants straddle a PHT midnight, so a
// device-timezone implementation would give a different answer on any runner not in PHT.
describe('today / nowTime are Philippine time', () => {
  it('16:30 UTC on Nov 5 is 00:30 on Nov 6 in Manila', () => {
    const now = new Date(Date.UTC(2026, 10, 5, 16, 30))
    expect(autofillValue('today', {}, now)).toBe('Nov 6, 2026')
    expect(autofillValue('nowTime', {}, now)).toBe('0030')
  })

  it('15:59 UTC is still the previous day, 23:59', () => {
    const now = new Date(Date.UTC(2026, 10, 5, 15, 59))
    expect(autofillValue('today', {}, now)).toBe('Nov 5, 2026')
    expect(autofillValue('nowTime', {}, now)).toBe('2359')
  })

  it('pads morning times and keeps the shape', () => {
    const now = new Date(Date.UTC(2026, 10, 5, 23, 5))
    expect(autofillValue('today', {}, now)).toBe('Nov 6, 2026')
    expect(autofillValue('nowTime', {}, now)).toBe('0705')
  })

  it('initialValues uses the instant it is given', () => {
    const parsed = parseTemplate('Date:\nTime:')
    const v = initialValues(parsed, {}, new Date(Date.UTC(2026, 10, 5, 16, 30)))
    expect(Object.values(v)).toEqual(['Nov 6, 2026', '0030'])
  })
})
