// The Other Activity form header prints "now" from a FAKE-UTC Date (PHT wall-clock digits
// in the UTC fields: new Date(Date.now() + 8h)), so it must render with timeZone 'UTC' and
// 24-hour time. Rendering it in Manila would add another 8 hours (spec §2 regression).
import { describe, it, expect } from 'vitest'
import { fmtPhtShifted } from '@/lib/sa-other/format'

describe('fmtPhtShifted', () => {
  it('renders the fake-UTC digits as-is, 24-hour, across midnight', () => {
    expect(fmtPhtShifted(new Date('2026-10-04T23:59:59Z'))).toBe('Oct 4, 2026, 23:59:59')
    expect(fmtPhtShifted(new Date('2026-10-05T00:00:00Z'))).toBe('Oct 5, 2026, 00:00:00')
  })
})
