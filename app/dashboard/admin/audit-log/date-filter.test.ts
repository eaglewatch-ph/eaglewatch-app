// auditLogDateBounds is shared by the Audit Log page (app/dashboard/admin/
// audit-log/page.tsx) and its CSV export (export/route.ts) so the two can
// never disagree on which rows a `from`/`to` date-range filter includes.
// This pins it to `phtDayBoundsUtc` — a naive `${date}T00:00:00Z` bound
// drops the first 8h of the PHT day (CLAUDE.md invariant #5).
import { describe, it, expect } from 'vitest'
import { auditLogDateBounds, parseAuditLogHours } from './date-filter'
import { phtDayBoundsUtc } from '@/lib/datetime/pht'

describe('auditLogDateBounds', () => {
  it('converts a from/to PHT date range to PHT-day UTC bounds', () => {
    const bounds = auditLogDateBounds('2026-06-01', '2026-06-15')
    expect(bounds).toEqual({
      gte: phtDayBoundsUtc('2026-06-01').gteUtc,
      lte: phtDayBoundsUtc('2026-06-15').lteUtc,
    })
    // Pin the literal instants so a regression to the naive
    // `${date}T00:00:00Z` shape (8h too early) fails loudly.
    expect(bounds.gte).toBe('2026-05-31T16:00:00.000Z')
    expect(bounds.lte).toBe('2026-06-15T15:59:59.999Z')
  })

  it('omits a bound whose param is empty/missing', () => {
    expect(auditLogDateBounds('', '')).toEqual({})
    expect(auditLogDateBounds(undefined, null)).toEqual({})
    expect(auditLogDateBounds('2026-06-01')).toEqual({ gte: phtDayBoundsUtc('2026-06-01').gteUtc })
  })
})

// #2514: the Blocked-actions alert counts the last 24 h, so its link needs a rolling window; the date-only from/to
// bounds could only open the whole log. Shared with the CSV export, so a window on screen is the same in the file.
describe('auditLogDateBounds rolling hours window (#2514)', () => {
  const NOW = Date.parse('2026-10-06T12:00:00.000Z')

  it('hours=24 bounds created_at at now-24h, so the alert link lists only the rows its count covers', () => {
    expect(auditLogDateBounds('', '', 24, NOW)).toEqual({ gte: '2026-10-05T12:00:00.000Z' })
  })

  it('the LATER of from and hours wins as one gte, so neither filter silently widens the other', () => {
    // from 2026-10-06 starts at 10-05T16:00Z, later than now-24h (10-05T12:00Z), so from wins
    expect(auditLogDateBounds('2026-10-06', '', 24, NOW).gte).toBe('2026-10-05T16:00:00.000Z')
    // an old from does not widen the 24h window
    expect(auditLogDateBounds('2026-09-01', '', 24, NOW).gte).toBe('2026-10-05T12:00:00.000Z')
  })

  it('keeps the to bound alongside the window', () => {
    expect(auditLogDateBounds('', '2026-10-06', 24, NOW)).toEqual({
      gte: '2026-10-05T12:00:00.000Z',
      lte: phtDayBoundsUtc('2026-10-06').lteUtc,
    })
  })

  it('without hours the bounds are unchanged', () => {
    expect(auditLogDateBounds('2026-06-01', '', null, NOW)).toEqual({ gte: phtDayBoundsUtc('2026-06-01').gteUtc })
  })
})

describe('parseAuditLogHours', () => {
  it('accepts a positive integer and ignores anything else, so a hand-edited URL cannot break the page', () => {
    expect(parseAuditLogHours('24')).toBe(24)
    for (const bad of [undefined, null, '', '0', '-5', '1.5', 'abc', '24h', '1e3']) expect(parseAuditLogHours(bad)).toBeNull()
  })

  it('clamps to 90 days so a huge value cannot become an unbounded scan', () => {
    expect(parseAuditLogHours('999999')).toBe(24 * 90)
  })

  it('clamps an oversized digit string instead of dropping the bound, so a huge hours value cannot show the whole log', () => {
    expect(parseAuditLogHours('9'.repeat(30))).toBe(24 * 90)
  })

  it('a repeated ?hours= (an array from Next) uses the first value, so the page agrees with the chip and the CSV export', () => {
    expect(parseAuditLogHours(['24', '48'])).toBe(24)
    expect(parseAuditLogHours(['abc', '24'])).toBeNull()
    expect(parseAuditLogHours([])).toBeNull()
  })
})
