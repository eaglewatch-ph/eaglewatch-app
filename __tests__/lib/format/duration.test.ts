import { describe, it, expect } from 'vitest'
import { formatHM } from '@/lib/format/duration'

describe('formatHM', () => {
  it('returns "0m" for 0 minutes', () => {
    expect(formatHM(0)).toBe('0m')
  })

  it('formats 89 minutes as "1h 29m"', () => {
    expect(formatHM(89)).toBe('1h 29m')
  })

  it('formats exactly 60 minutes as "1h" (no trailing 0m)', () => {
    expect(formatHM(60)).toBe('1h')
  })

  it('rounds 89.7 to 90 and returns "1h 30m"', () => {
    expect(formatHM(89.7)).toBe('1h 30m')
  })

  it('rounds 0.4 to 0 and returns "0m"', () => {
    expect(formatHM(0.4)).toBe('0m')
  })

  it('clamps negative input to 0 and returns "0m"', () => {
    expect(formatHM(-5)).toBe('0m')
  })
})
