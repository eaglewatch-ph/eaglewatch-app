import { describe, it, expect } from 'vitest'
import { canNudge, DISCIPLINE_NUDGE_THROTTLE_HOURS, formatNudgedAgo, SYSTEM_NUDGER_LABEL } from './nudge-throttle'

describe('canNudge (discipline)', () => {
  it('allows when never nudged', () => {
    expect(canNudge(null, '2026-06-29T00:00:00Z')).toBe(true)
  })
  it('blocks within the 12h window', () => {
    expect(canNudge('2026-06-29T00:00:00Z', '2026-06-29T06:00:00Z')).toBe(false) // 6h < 12h
  })
  it('allows once the window has elapsed', () => {
    expect(canNudge('2026-06-29T00:00:00Z', '2026-06-29T13:00:00Z')).toBe(true) // 13h >= 12h
  })
  it('allows exactly at the boundary', () => {
    expect(canNudge('2026-06-29T00:00:00Z', '2026-06-29T12:00:00Z')).toBe(true) // 12h == 12h
  })
  it('treats unparseable timestamps as allowed (never silently swallow a nudge)', () => {
    expect(canNudge('not-a-date', '2026-06-29T00:00:00Z')).toBe(true)
  })
  it('defaults to a 12h throttle', () => {
    expect(DISCIPLINE_NUDGE_THROTTLE_HOURS).toBe(12)
  })
})

describe('formatNudgedAgo', () => {
  const now = Date.parse('2026-06-30T12:00:00Z')
  it('returns "just now" under a minute', () => {
    expect(formatNudgedAgo('2026-06-30T11:59:30Z', now)).toBe('just now')
  })
  it('formats minutes', () => {
    expect(formatNudgedAgo('2026-06-30T11:45:00Z', now)).toBe('15m ago')
  })
  it('formats hours', () => {
    expect(formatNudgedAgo('2026-06-30T07:00:00Z', now)).toBe('5h ago')
  })
  it('formats days', () => {
    expect(formatNudgedAgo('2026-06-28T12:00:00Z', now)).toBe('2d ago')
  })
  it('returns "" on unparseable input', () => {
    expect(formatNudgedAgo('not-a-date', now)).toBe('')
  })
  it('clamps a future instant to "just now"', () => {
    expect(formatNudgedAgo('2026-06-30T12:05:00Z', now)).toBe('just now')
  })
  it('exposes the system nudger label', () => {
    expect(SYSTEM_NUDGER_LABEL).toBe('Eagle Watch (automated)')
  })
})
