import { describe, it, expect } from 'vitest'
import { pickNextDayOff } from '../day-off'

describe('pickNextDayOff', () => {
  it('returns the soonest future approved DO date', () => {
    expect(pickNextDayOff(
      [{ start_date: '2026-06-25' }, { start_date: '2026-06-20' }, { start_date: '2026-06-30' }],
      '2026-06-17',
    )).toBe('2026-06-20')
  })
  it('ignores past dates', () => {
    expect(pickNextDayOff([{ start_date: '2026-06-10' }], '2026-06-17')).toBeNull()
  })
  it('includes today', () => {
    expect(pickNextDayOff([{ start_date: '2026-06-17' }], '2026-06-17')).toBe('2026-06-17')
  })
  it('null when empty', () => {
    expect(pickNextDayOff([], '2026-06-17')).toBeNull()
  })
})
