import { describe, it, expect, vi, afterEach } from 'vitest'
import { renderHook, cleanup } from '@testing-library/react'
import { useResetAfterBfcacheSubmit } from '../use-reset-after-bfcache-submit'

function pageshow(persisted: boolean) {
  const e = new Event('pageshow') as Event & { persisted: boolean }
  Object.defineProperty(e, 'persisted', { value: persisted })
  window.dispatchEvent(e)
}

afterEach(cleanup)

describe('useResetAfterBfcacheSubmit', () => {
  it('persisted pageshow after a confirmed submit resets once and clears the flag', () => {
    const ref = { current: true }
    const reset = vi.fn()
    renderHook(() => useResetAfterBfcacheSubmit(ref, reset))
    pageshow(true)
    expect(reset).toHaveBeenCalledTimes(1)
    expect(ref.current).toBe(false)
    pageshow(true)
    expect(reset).toHaveBeenCalledTimes(1)
  })

  it('persisted pageshow with nothing submitted does not reset', () => {
    const ref = { current: false }
    const reset = vi.fn()
    renderHook(() => useResetAfterBfcacheSubmit(ref, reset))
    pageshow(true)
    expect(reset).not.toHaveBeenCalled()
  })

  it('a non-persisted pageshow does not reset, even after a submit', () => {
    const ref = { current: true }
    const reset = vi.fn()
    renderHook(() => useResetAfterBfcacheSubmit(ref, reset))
    pageshow(false)
    expect(reset).not.toHaveBeenCalled()
    expect(ref.current).toBe(true)
  })

  it('removes the listener on unmount', () => {
    const ref = { current: true }
    const reset = vi.fn()
    const { unmount } = renderHook(() => useResetAfterBfcacheSubmit(ref, reset))
    unmount()
    pageshow(true)
    expect(reset).not.toHaveBeenCalled()
  })

  it('calls the latest reset callback', () => {
    const ref = { current: true }
    const first = vi.fn()
    const second = vi.fn()
    const { rerender } = renderHook(({ cb }) => useResetAfterBfcacheSubmit(ref, cb), { initialProps: { cb: first } })
    rerender({ cb: second })
    pageshow(true)
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
  })
})
