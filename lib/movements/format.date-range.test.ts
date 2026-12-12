// The Queue's narrow Date column draws each piece unbroken: a same-month range ("Nov 28-30, 2026", 123-130 px in Geist) was one
// piece and ran past the 116 px column into Arrival. It must break after its comma (#2609 PR 3b-2a).
import { describe, expect, it } from 'vitest'
import { dateRangePieces } from './format'

describe('dateRangePieces', () => {
  it('a same-month range breaks after its comma', () => {
    expect(dateRangePieces('Nov 28-30, 2026')).toEqual(['Nov 28-30,', '2026'])
  })
  it('a two-date range breaks between its dates, never inside one', () => {
    expect(dateRangePieces('Nov 28 - Dec 3, 2026')).toEqual(['Nov 28', '– Dec 3, 2026'])
    expect(dateRangePieces('Dec 28, 2026 - Jan 3, 2027')).toEqual(['Dec 28, 2026', '– Jan 3, 2027'])
  })
  it('a single date may break after its comma; a dash stays whole', () => {
    expect(dateRangePieces('Sep 28, 2026')).toEqual(['Sep 28,', '2026'])
    expect(dateRangePieces('—')).toEqual(['—'])
  })
})
