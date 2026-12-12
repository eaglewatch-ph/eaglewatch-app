import { describe, it, expect } from 'vitest'
import { numberToWords } from './number-to-words'

describe('numberToWords', () => {
  it('handles zero', () => expect(numberToWords(0)).toBe('Zero (0)'))
  it('handles 1', () => expect(numberToWords(1)).toBe('One (1)'))
  it('handles teens', () => expect(numberToWords(13)).toBe('Thirteen (13)'))
  it('handles 21', () => expect(numberToWords(21)).toBe('Twenty One (21)'))
  it('handles 32', () => expect(numberToWords(32)).toBe('Thirty Two (32)'))
  it('handles 100', () => expect(numberToWords(100)).toBe('One Hundred (100)'))
  it('handles 112', () => expect(numberToWords(112)).toBe('One Hundred Twelve (112)'))
})
