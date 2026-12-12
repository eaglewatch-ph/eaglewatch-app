import { describe, it, expect, vi, afterEach } from 'vitest'
import { doc201WindowStartIso } from './read'

describe('doc201WindowStartIso — PHT-correct lower bound for the rejected/renewed windows', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('anchors "days: 0" (since the start of today) at PHT midnight, not UTC midnight', () => {
    // 2026-09-28T23:30:00Z is 07:30 on 2026-09-29 in Manila (UTC+8) — the PHT
    // calendar day has already rolled over even though the UTC date has not.
    // The naive `${date}T00:00:00.000Z` shape this replaces would have used
    // the UTC date (28th) and produced 2026-09-28T00:00:00.000Z — 16h early.
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-28T23:30:00Z'))
    expect(doc201WindowStartIso(0)).toBe('2026-09-28T16:00:00.000Z')
  })

  it('subtracts whole PHT calendar days for a rolling window (e.g. the 30-day rejected window)', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-28T23:30:00Z')) // PHT: 2026-09-29
    // 30 days back from the PHT day 2026-09-29 is 2026-08-30, whose PHT
    // midnight is 2026-08-29T16:00:00.000Z UTC.
    expect(doc201WindowStartIso(30)).toBe('2026-08-29T16:00:00.000Z')
  })

  it('matches phtDayBoundsUtc(addDaysPHT(todayPHT(), -days)).gteUtc exactly', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T04:00:00Z')) // PHT: 2026-01-01 12:00
    const { phtDayBoundsUtc, addDaysPHT, todayPHT } = await import('@/lib/datetime/pht')
    expect(doc201WindowStartIso(7)).toBe(phtDayBoundsUtc(addDaysPHT(todayPHT(), -7)).gteUtc)
  })
})
