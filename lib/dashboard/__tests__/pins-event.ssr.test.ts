// Node environment (no window): the helpers must not throw.
import { describe, it, expect, vi } from 'vitest'
import { dispatchPinsChanged, getPinsVersion, onPinsChanged } from '../pins-event'

describe('pins-event without a window (SSR)', () => {
  it('dispatch and subscribe are safe no-ops, but the version still bumps', () => {
    expect(typeof window).toBe('undefined')
    const cb = vi.fn()
    const off = onPinsChanged(cb)
    const v0 = getPinsVersion()
    expect(() => dispatchPinsChanged({ id: 'a', pinned: true })).not.toThrow()
    expect(getPinsVersion()).toBe(v0 + 1)
    expect(() => off()).not.toThrow()
    expect(cb).not.toHaveBeenCalled()
  })
})
