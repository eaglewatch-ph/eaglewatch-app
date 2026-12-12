import { describe, expect, it } from 'vitest'
import { movementTransitionWarning } from '../transition-warnings'

const PROMPT = 'if that store has since closed, you will be asked before the guard is put back without a store'

describe('movementTransitionWarning — closed store copy', () => {
  it.each([['acknowledged', 'cancelled'], ['deployed', 'cancelled']])('%s -> %s tells the admin they will be asked, not that the store is cleared', (from, to) => {
    const text = movementTransitionWarning(from, to)
    expect(text).toContain(PROMPT)
    expect(text).not.toMatch(/clear if|or clears if|was terminated/)
  })
})
