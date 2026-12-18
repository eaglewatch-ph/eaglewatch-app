import { describe, expect, it } from 'vitest'
import { formatSparkTick, formatSparkValue } from './spark-format'

// Catches: the expanded sparkline's 56px Y axis clipping the minus sign off a signed "yrs" tick at 12 px,
// so a negative net-change tick reads as positive. The unit is dropped from the tick, never the sign.
describe('formatSparkTick', () => {
  it('keeps the sign and drops the unit on signed flow ticks', () => {
    expect(formatSparkTick(-200, 'net')).toBe('−200.0')
    expect(formatSparkTick(150.5, 'net')).toBe('+150.5')
    expect(formatSparkTick(12.3, 'gainedYears')).toBe('+12.3')
    expect(formatSparkTick(96.3, 'lostYears')).toBe('−96.3')
    expect(formatSparkTick(0, 'net')).toBe('0.0')
  })

  it('leaves the tooltip readout with its unit', () => {
    expect(formatSparkValue(-200, 'net')).toBe('−200.0 yrs')
  })
})
