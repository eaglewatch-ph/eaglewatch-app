import { describe, it, expect } from 'vitest'
import { suggestStartFor } from './suggest-start'

const DAY_MS = 24 * 3600 * 1000
const NOW = Date.parse('2026-06-10T12:00:00.000Z')

describe('suggestStartFor', () => {
  it('is "open" for a start well within 24h', () => {
    const submitted_at = new Date(NOW - 5 * 3600_000).toISOString() // 5h old
    expect(suggestStartFor({ submitted_at, type: 'start' }, NOW)).toEqual({
      kind: 'open',
      startAt: submitted_at,
    })
  })

  it('is "open" at exactly 24h old (inclusive boundary)', () => {
    const submitted_at = new Date(NOW - DAY_MS).toISOString()
    expect(suggestStartFor({ submitted_at, type: 'start' }, NOW)).toEqual({
      kind: 'open',
      startAt: submitted_at,
    })
  })

  it('is "stale" just past 24h old', () => {
    const submitted_at = new Date(NOW - DAY_MS - 1).toISOString()
    expect(suggestStartFor({ submitted_at, type: 'start' }, NOW)).toEqual({
      kind: 'stale',
      startAt: submitted_at,
    })
  })

  it('is "stale" for a start several days old (forgotten End)', () => {
    const submitted_at = new Date(NOW - 4 * DAY_MS).toISOString()
    expect(suggestStartFor({ submitted_at, type: 'start' }, NOW)).toEqual({
      kind: 'stale',
      startAt: submitted_at,
    })
  })

  it('is "none" when the latest worked sound-off is an end (no open session)', () => {
    const submitted_at = new Date(NOW - 1 * 3600_000).toISOString()
    expect(suggestStartFor({ submitted_at, type: 'end' }, NOW)).toEqual({ kind: 'none' })
  })

  it('is "none" when there is no worked sound-off at all', () => {
    expect(suggestStartFor(null, NOW)).toEqual({ kind: 'none' })
  })

  it('is "none" for an unparsable timestamp rather than throwing', () => {
    expect(suggestStartFor({ submitted_at: 'not-a-date', type: 'start' }, NOW)).toEqual({ kind: 'none' })
  })
})
