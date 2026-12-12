import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import {
  fmtDate,
  fmtDateRangeParts,
  isPrintableForReview,
  orderPrintLabel,
  orderVoidLabel,
  formatSignatoryName,
} from '@/lib/movements/format'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

describe('formatSignatoryName — natural "First Last" for signature lines', () => {
  it('prefers explicit first/last columns', () => {
    expect(formatSignatoryName({ first_name: 'Alex', last_name: 'Cruz', full_name: 'Cruz, Alex' })).toBe('Alex Cruz')
  })
  it('flips a sortable "Last, First" full_name when columns are missing', () => {
    expect(formatSignatoryName({ full_name: 'Cruz, Alex' })).toBe('Alex Cruz')
  })
  it('handles a middle initial in the "First" part', () => {
    expect(formatSignatoryName({ full_name: 'Vovomi, Puputi John V.' })).toBe('Puputi John V. Vovomi')
  })
  it('returns a plain full_name unchanged when it has no comma', () => {
    expect(formatSignatoryName({ full_name: 'Alex Cruz' })).toBe('Alex Cruz')
  })
  it('returns empty string for empty input (callers render their own placeholder)', () => {
    expect(formatSignatoryName({})).toBe('')
    expect(formatSignatoryName({ first_name: '', last_name: '', full_name: '' })).toBe('')
  })
})

// formatPhtDateTime(…, 'medium') (was fmtDateTime) must pin to Asia/Manila so server (SSR/UTC) and client (browser)
// render identical text — otherwise React hydration error #418 fires on the
// guard-movement queue. We force a NON-PHT runtime timezone here so the test
// fails if the explicit `timeZone: 'Asia/Manila'` is ever dropped (it would
// then format in UTC and produce a different string).
describe('formatPhtDateTime medium — timezone-pinned (hydration-safe)', () => {
  const original = process.env.TZ
  beforeAll(() => { process.env.TZ = 'UTC' })
  afterAll(() => { process.env.TZ = original })

  it('renders a UTC timestamp in PHT regardless of runtime timezone', () => {
    // 19:00Z is 03:00 the NEXT day in PHT — proves the zone is applied.
    expect(formatPhtDateTime('2026-05-29T19:00:00Z', 'medium')).toBe('May 30, 2026, 3:00 AM')
  })

  it('renders a same-day PHT morning time', () => {
    expect(formatPhtDateTime('2026-05-30T01:00:00Z', 'medium')).toBe('May 30, 2026, 9:00 AM')
  })
})

describe('fmtDate / fmtDateRangeParts — noon-UTC anchored (date-only, TZ-safe)', () => {
  it('formats a single date', () => {
    expect(fmtDate('2026-05-30')).toBe('May 30, 2026')
    expect(fmtDate(null)).toBe('—')
  })

  it('formats a same-month range with day count', () => {
    const { dateRange, dayLabel } = fmtDateRangeParts('2026-05-28', '2026-06-02')
    expect(dateRange).toBe('May 28 - Jun 2, 2026')
    expect(dayLabel).toBe('6 days')
  })

  it('no end date → single date, no day label', () => {
    const { dateRange, dayLabel } = fmtDateRangeParts('2026-05-30', null)
    expect(dateRange).toBe('May 30, 2026')
    expect(dayLabel).toBeNull()
  })
})

describe('isPrintableForReview — AO View/Print link gating', () => {
  // The critical regression: an admin-filed Assignment Order lands in
  // review_status='deployed' (#244), NEVER 'acknowledged'. The old
  // `=== 'acknowledged'` gate hid the Print link for every admin AO.
  it('shows for a deployed Assignment Order (the normal admin-filed state)', () => {
    expect(isPrintableForReview('assignment_order', 'deployed')).toBe(true)
  })

  it('shows for a pending Assignment Order (screenshot case)', () => {
    expect(isPrintableForReview('assignment_order', 'pending')).toBe(true)
  })

  it('shows for acknowledged / flagged / needs_review orders', () => {
    expect(isPrintableForReview('assignment_order', 'acknowledged')).toBe(true)
    expect(isPrintableForReview('assignment_order', 'flagged')).toBe(true)
    expect(isPrintableForReview('assignment_order', 'needs_review')).toBe(true)
  })

  it('hides for VOID orders (cancelled / withdrawn) — never hand out a void order', () => {
    expect(isPrintableForReview('assignment_order', 'cancelled')).toBe(false)
    expect(isPrintableForReview('assignment_order', 'withdrawn')).toBe(false)
  })

  it('covers the other printable order types (interview / OJT)', () => {
    expect(isPrintableForReview('for_interview', 'acknowledged')).toBe(true)
    expect(isPrintableForReview('for_ojt', 'deployed')).toBe(true)
    expect(isPrintableForReview('for_interview', 'cancelled')).toBe(false)
  })

  it('hides for non-printable movement types regardless of status', () => {
    expect(isPrintableForReview('on_sick_leave', 'acknowledged')).toBe(false)
    expect(isPrintableForReview('resigned', 'deployed')).toBe(false)
  })
})

describe('orderPrintLabel', () => {
  it('labels each printable order type', () => {
    expect(orderPrintLabel('assignment_order')).toBe('Print Assignment Order')
    expect(orderPrintLabel('for_interview')).toBe('Print Interview Order')
    expect(orderPrintLabel('for_ojt')).toBe('Print OJT Order')
  })

  it('defaults to Assignment Order for any other type', () => {
    expect(orderPrintLabel('something_else')).toBe('Print Assignment Order')
  })
})

describe('orderVoidLabel — VOID watermark word', () => {
  it('stamps cancelled / withdrawn orders', () => {
    expect(orderVoidLabel('cancelled')).toBe('CANCELLED')
    expect(orderVoidLabel('withdrawn')).toBe('WITHDRAWN')
  })

  it('returns null for live orders (no watermark)', () => {
    expect(orderVoidLabel('deployed')).toBeNull()
    expect(orderVoidLabel('acknowledged')).toBeNull()
    expect(orderVoidLabel('pending')).toBeNull()
    expect(orderVoidLabel('flagged')).toBeNull()
  })

  it('agrees with isPrintableForReview on what counts as void', () => {
    // A status is hidden from list surfaces exactly when it has a void label.
    expect(isPrintableForReview('assignment_order', 'cancelled')).toBe(false)
    expect(orderVoidLabel('cancelled')).not.toBeNull()
    expect(isPrintableForReview('assignment_order', 'deployed')).toBe(true)
    expect(orderVoidLabel('deployed')).toBeNull()
  })
})
