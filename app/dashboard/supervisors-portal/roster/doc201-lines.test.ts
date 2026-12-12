import { describe, it, expect } from 'vitest'
import {
  formatDoc201Overdue,
  formatDoc201DueIn,
  isDoc201SevereOverdue,
  nextDoc201Mode,
  shouldShowFilterPill,
  DOC201_HUMANIZE_AFTER_DAYS,
  DOC201_SEVERE_OVERDUE_DAYS,
} from './doc201-lines'

describe('formatDoc201Overdue', () => {
  it('keeps raw days at or below the humanize threshold', () => {
    expect(formatDoc201Overdue(1, '2026-07-25', '2026-07-26')).toBe('1d overdue')
    expect(formatDoc201Overdue(42, '2026-06-14', '2026-07-26')).toBe('42d overdue')
    // Exactly at the threshold stays raw — only *past* 90 days humanizes.
    expect(formatDoc201Overdue(DOC201_HUMANIZE_AFTER_DAYS, '2026-04-27', '2026-07-26'))
      .toBe('90d overdue')
  })

  it('humanizes past the threshold to compact months', () => {
    // 2026-03-01 → 2026-07-26 is 147 days ≈ 4 whole months.
    expect(formatDoc201Overdue(147, '2026-03-01', '2026-07-26')).toBe('4m overdue')
  })

  it('humanizes a year-plus lapse to "Ny Nm"', () => {
    // 2025-05-01 → 2026-07-26 is ~1y 2m.
    expect(formatDoc201Overdue(451, '2025-05-01', '2026-07-26')).toBe('1y 2m overdue')
  })

  it('drops the months part on a whole-year lapse', () => {
    expect(formatDoc201Overdue(365, '2025-07-26', '2026-07-26')).toBe('1y overdue')
  })

  it('falls back to raw days when the expiry date is unusable', () => {
    // A future / unparseable expiry makes formatTenure return null; the label
    // must still say something rather than crashing or printing "null overdue".
    expect(formatDoc201Overdue(200, 'not-a-date', '2026-07-26')).toBe('200d overdue')
  })
})

describe('isDoc201SevereOverdue', () => {
  it('flags a year or more', () => {
    expect(isDoc201SevereOverdue(DOC201_SEVERE_OVERDUE_DAYS)).toBe(true)
    expect(isDoc201SevereOverdue(900)).toBe(true)
  })
  it('does not flag shorter lapses', () => {
    expect(isDoc201SevereOverdue(364)).toBe(false)
    expect(isDoc201SevereOverdue(1)).toBe(false)
  })
})

describe('formatDoc201DueIn', () => {
  it('says "due today" on the expiry date', () => {
    expect(formatDoc201DueIn(0)).toBe('due today')
  })
  it('counts down in whole days', () => {
    expect(formatDoc201DueIn(1)).toBe('in 1d')
    expect(formatDoc201DueIn(30)).toBe('in 30d')
  })
})

describe('nextDoc201Mode', () => {
  it('activates a mode from none', () => {
    expect(nextDoc201Mode('none', 'expired')).toBe('expired')
  })
  it('clears the mode when its own pill is clicked again', () => {
    expect(nextDoc201Mode('expired', 'expired')).toBe('none')
  })
  it('switches directly from expired to expiring (mutual exclusion)', () => {
    expect(nextDoc201Mode('expired', 'expiring')).toBe('expiring')
  })
  it('switches directly from expiring to expired (symmetric case)', () => {
    expect(nextDoc201Mode('expiring', 'expired')).toBe('expired')
  })
})

describe('shouldShowFilterPill', () => {
  it('hides an inactive pill with nothing to show', () => {
    expect(shouldShowFilterPill(0, false)).toBe(false)
  })
  it('shows an inactive pill once it has matches', () => {
    expect(shouldShowFilterPill(3, false)).toBe(true)
  })
  it('keeps an active pill rendered even at count zero', () => {
    // The dead-end bug: a realtime refresh drops the last matching guard
    // while the filter is still applied — the pill must stay visible so the
    // user can clear it, not disappear and leave an unexplained empty table.
    expect(shouldShowFilterPill(0, true)).toBe(true)
  })
  it('keeps an active pill rendered with matches too', () => {
    expect(shouldShowFilterPill(5, true)).toBe(true)
  })
})
