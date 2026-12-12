import { describe, it, expect } from 'vitest'
import { deltaText, deltaTone } from '../delta-cell'

describe('man-hours Δ cell', () => {
  it('zero is a muted 0 on any date', () => {
    expect(deltaText(0)).toBe('0')
    expect(deltaTone(0, true)).toBe('text-gray-500')
    expect(deltaTone(0, false)).toBe('text-gray-500')
  })
  it('non-zero is signed + grouped, red only today', () => {
    expect(deltaText(1234)).toBe('+1,234')
    expect(deltaText(-8)).toBe('-8')
    expect(deltaText(2.6)).toBe('+3')
    expect(deltaTone(5, true)).toBe('text-red-600')
    expect(deltaTone(-5, false)).toBe('text-gray-500')
  })
  it('a fraction that rounds to zero reads and colours as zero', () => {
    expect(deltaText(0.4)).toBe('0')
    expect(deltaText(-0.4)).toBe('0')
    expect(deltaTone(0.4, true)).toBe('text-gray-500')
  })
})
