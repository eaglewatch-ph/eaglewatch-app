import { describe, it, expect } from 'vitest'
import { canNudge } from './nudge-throttle'

const NOW = '2026-06-05T12:00:00.000Z'

describe('canNudge', () => {
  it('allows the first nudge (never nudged before)', () => {
    expect(canNudge(null, NOW, 6)).toBe(true)
  })

  it('blocks a repeat nudge inside the throttle window', () => {
    expect(canNudge('2026-06-05T10:00:00.000Z', NOW, 6)).toBe(false) // 2h ago
    expect(canNudge('2026-06-05T06:30:00.000Z', NOW, 6)).toBe(false) // 5.5h ago
  })

  it('allows a nudge once the throttle window has passed', () => {
    expect(canNudge('2026-06-05T06:00:00.000Z', NOW, 6)).toBe(true)  // exactly 6h
    expect(canNudge('2026-06-04T12:00:00.000Z', NOW, 6)).toBe(true)  // a day ago
  })

  it('fails open on an unparseable timestamp', () => {
    expect(canNudge('not-a-date', NOW, 6)).toBe(true)
  })
})
