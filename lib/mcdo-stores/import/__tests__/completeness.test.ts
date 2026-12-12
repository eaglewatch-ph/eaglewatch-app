import { describe, it, expect } from 'vitest'
import { evaluateCompleteness } from '../completeness'

describe('evaluateCompleteness', () => {
  it('pauses closures when the file looks partial (<60% of active)', () => {
    const c = evaluateCompleteness({ parsedPresent: 100, currentActive: 500, closedCount: 400 })
    expect(c.closuresPaused).toBe(true)
    expect(c.closeConfirmRequired).toBe(false) // moot while paused
  })
  it('runs closures for a complete file', () => {
    const c = evaluateCompleteness({ parsedPresent: 505, currentActive: 510, closedCount: 5 })
    expect(c.closuresPaused).toBe(false)
  })
  it('requires explicit confirm when closures exceed the threshold', () => {
    // 510 active → threshold = min(51, 15) = 15; 20 closures > 15
    const c = evaluateCompleteness({ parsedPresent: 490, currentActive: 510, closedCount: 20 })
    expect(c.closuresPaused).toBe(false)
    expect(c.closeConfirmRequired).toBe(true)
  })
  it('no confirm needed for a handful of closures', () => {
    const c = evaluateCompleteness({ parsedPresent: 508, currentActive: 510, closedCount: 2 })
    expect(c.closeConfirmRequired).toBe(false)
  })
  it('handles an empty DB (first import) without dividing by zero', () => {
    const c = evaluateCompleteness({ parsedPresent: 510, currentActive: 0, closedCount: 0 })
    expect(c.closuresPaused).toBe(false)
  })
})
