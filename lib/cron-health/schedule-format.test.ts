import { describe, it, expect } from 'vitest'
import { describeSchedule } from './schedule-format'

describe('describeSchedule', () => {
  it('every-N-minutes', () => {
    expect(describeSchedule('*/15 * * * *')).toBe('Every 15 min')
    expect(describeSchedule('*/5 * * * *')).toBe('Every 5 min')
  })
  it('hourly', () => {
    expect(describeSchedule('0 * * * *')).toBe('Hourly')
  })
  it('daily at a fixed UTC time → shown in PHT (UTC+8)', () => {
    expect(describeSchedule('0 22 * * *')).toBe('Daily 06:00 PHT')  // 22:00 UTC + 8h = 06:00 next day
    expect(describeSchedule('30 16 * * *')).toBe('Daily 00:30 PHT') // 16:30 UTC + 8h = 00:30
  })
  // Catches: a twice-a-day job shown on Cron Health as a raw UTC expression.
  it('daily at several hours, listed in PHT order', () => {
    expect(describeSchedule('30 0,22 * * *')).toBe('Daily 06:30, 08:30 PHT')
  })
  it('weekly on specific day(s)', () => {
    expect(describeSchedule('30 0 * * 1')).toBe('Weekly (Mon) 08:30 PHT')   // 00:30 UTC Mon +8h = 08:30 Mon
    expect(describeSchedule('0 0 * * 1,4')).toBe('Weekly (Mon, Thu) 08:00 PHT')
    // Sat 18:00 UTC + 8h rolls to Sun 02:00 PHT — exercises the phtDow rollover
    expect(describeSchedule('0 18 * * 6')).toBe('Weekly (Sun) 02:00 PHT')
  })
  it('falls back to the raw expression for anything it does not recognise', () => {
    expect(describeSchedule('15 3 1 * *')).toBe('15 3 1 * *')
    expect(describeSchedule('')).toBe('')
    expect(describeSchedule('not a cron')).toBe('not a cron')
  })
})
