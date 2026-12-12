import { describe, it, expect } from 'vitest'
import { shouldBeOffDuty } from './licence-duty'

const TODAY = '2026-11-14'

describe('shouldBeOffDuty', () => {
  it('on_duty with a licence that expired yesterday: yes', () => {
    expect(shouldBeOffDuty({ status: 'on_duty', licenceExpiryDate: '2026-11-13', today: TODAY })).toBe(true)
  })
  it('on_duty with a licence expiring today: no (today is still valid)', () => {
    expect(shouldBeOffDuty({ status: 'on_duty', licenceExpiryDate: TODAY, today: TODAY })).toBe(false)
  })
  it('borrowed with an expired licence: yes', () => {
    expect(shouldBeOffDuty({ status: 'borrowed', licenceExpiryDate: '2026-01-01', today: TODAY })).toBe(true)
  })
  it('reserve with an expired licence: no (not on an on-duty status)', () => {
    expect(shouldBeOffDuty({ status: 'reserve', licenceExpiryDate: '2026-01-01', today: TODAY })).toBe(false)
  })
  it('a future licence or none at all: no', () => {
    expect(shouldBeOffDuty({ status: 'on_duty', licenceExpiryDate: '2026-12-01', today: TODAY })).toBe(false)
    expect(shouldBeOffDuty({ status: 'on_duty', licenceExpiryDate: null, today: TODAY })).toBe(false)
  })
  it('the input has no renewal-in-review field: an expired on_duty guard stays flagged while a renewal is in review', () => {
    // The helper only reads status + date, so a renewal in review cannot switch the marker off (the owner: they cannot continue duty).
    const row = { status: 'on_duty', licenceExpiryDate: '2026-10-01', today: TODAY, renewalInReview: true }
    expect(shouldBeOffDuty(row)).toBe(true)
  })
})
