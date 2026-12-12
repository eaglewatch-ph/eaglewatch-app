// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest'
import {
  PINS_CHANGED_EVENT,
  dispatchPinsChanged,
  getPinsVersion,
  onPinsChanged,
} from '../pins-event'

describe('pins-event', () => {
  it('delivers the detail to subscribers', () => {
    const cb = vi.fn()
    const off = onPinsChanged(cb)
    dispatchPinsChanged({ id: 'a', pinned: false })
    dispatchPinsChanged({ id: 'b', pinned: true })
    expect(cb.mock.calls).toEqual([[{ id: 'a', pinned: false }], [{ id: 'b', pinned: true }]])
    off()
  })

  it('stops delivering after unsubscribe', () => {
    const cb = vi.fn()
    const off = onPinsChanged(cb)
    off()
    dispatchPinsChanged({ id: 'a', pinned: true })
    expect(cb).not.toHaveBeenCalled()
  })

  it('bumps a monotonic version on every dispatch, even with no subscriber', () => {
    const v0 = getPinsVersion()
    dispatchPinsChanged({ id: 'a', pinned: true })
    expect(getPinsVersion()).toBe(v0 + 1)
    dispatchPinsChanged({ id: 'a', pinned: false })
    expect(getPinsVersion()).toBe(v0 + 2)
  })

  it('uses the documented DOM event name', () => {
    const listener = vi.fn()
    window.addEventListener(PINS_CHANGED_EVENT, listener)
    dispatchPinsChanged({ id: 'a', pinned: true })
    expect(PINS_CHANGED_EVENT).toBe('eaglewatch:pins-changed')
    expect(listener).toHaveBeenCalledTimes(1)
    window.removeEventListener(PINS_CHANGED_EVENT, listener)
  })

  it('ignores malformed events', () => {
    const cb = vi.fn()
    const off = onPinsChanged(cb)
    window.dispatchEvent(new CustomEvent(PINS_CHANGED_EVENT))
    window.dispatchEvent(new CustomEvent(PINS_CHANGED_EVENT, { detail: { pinned: true } }))
    expect(cb).not.toHaveBeenCalled()
    off()
  })
})
