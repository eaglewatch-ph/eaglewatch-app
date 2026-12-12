import { describe, it, expect } from 'vitest'
import { agingDays, agingLabel, agingTone } from '../aging'

const NOW = Date.parse('2026-08-13T12:00:00Z')
const ago = (ms: number) => new Date(NOW - ms).toISOString()
const HOUR = 3_600_000
const DAY = 86_400_000

describe('agingLabel', () => {
  it('renders sub-hour as <1h', () => {
    expect(agingLabel(ago(30 * 60_000), NOW)).toBe('<1h')
  })
  it('renders hours under a day', () => {
    expect(agingLabel(ago(5 * HOUR), NOW)).toBe('5h')
    expect(agingLabel(ago(23 * HOUR), NOW)).toBe('23h')
  })
  it('renders whole days from 24h up', () => {
    expect(agingLabel(ago(DAY), NOW)).toBe('1d')
    expect(agingLabel(ago(10 * DAY + 5 * HOUR), NOW)).toBe('10d')
  })
  it('clamps future timestamps to <1h', () => {
    expect(agingLabel(ago(-HOUR), NOW)).toBe('<1h')
  })
})

describe('agingDays', () => {
  it('floors to whole days and never goes negative', () => {
    expect(agingDays(ago(2 * DAY + 23 * HOUR), NOW)).toBe(2)
    expect(agingDays(ago(-DAY), NOW)).toBe(0)
  })
})

describe('agingTone', () => {
  it('escalates fresh → warm → stale at 1d and 3d', () => {
    expect(agingTone(ago(HOUR), NOW, false)).toBe('fresh')
    expect(agingTone(ago(DAY), NOW, false)).toBe('warm')
    expect(agingTone(ago(3 * DAY), NOW, false)).toBe('stale')
  })
  it('is neutral for closed leads regardless of age', () => {
    expect(agingTone(ago(30 * DAY), NOW, true)).toBe('closed')
  })
})
