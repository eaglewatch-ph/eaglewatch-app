import { describe, it, expect } from 'vitest'
import { densityPadY } from './density'

describe('densityPadY', () => {
  it('collapses to py-1 when compact (string density)', () => {
    expect(densityPadY('compact')).toBe('py-1')
  })

  it('returns the default comfortable class when comfortable', () => {
    expect(densityPadY('comfortable')).toBe('py-2.5')
  })

  it('preserves a custom comfortable value', () => {
    expect(densityPadY('comfortable', 'py-3')).toBe('py-3')
    expect(densityPadY('compact', 'py-3')).toBe('py-1')
  })

  it('accepts a boolean (true = compact) so the queue shell can reuse it', () => {
    expect(densityPadY(true, 'py-2.5')).toBe('py-1')
    expect(densityPadY(false, 'py-2.5')).toBe('py-2.5')
    expect(densityPadY(true, 'py-2')).toBe('py-1')
  })
})
