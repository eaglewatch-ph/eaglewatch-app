/**
 * @vitest-environment jsdom
 */
import React from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'

describe('useResetTimer', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('runs fn once after ms', async () => {
    const { result } = renderHook(() => useResetTimer())
    const fn = vi.fn()
    await act(async () => { result.current.after(fn, 1000) })
    await act(async () => { vi.advanceTimersByTime(999) })
    expect(fn).not.toHaveBeenCalled()
    await act(async () => { vi.advanceTimersByTime(1) })
    expect(fn).toHaveBeenCalledTimes(1)
    await act(async () => { vi.advanceTimersByTime(5000) })
    expect(fn).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a second after() replaces the first so only the second fn runs', async () => {
    const { result } = renderHook(() => useResetTimer())
    const first = vi.fn()
    const second = vi.fn()
    await act(async () => { result.current.after(first, 1000) })
    await act(async () => { vi.advanceTimersByTime(600) })
    await act(async () => { result.current.after(second, 1000) })
    // The first timer's original deadline (t=1000) passes without effect.
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(first).not.toHaveBeenCalled()
    expect(second).not.toHaveBeenCalled()
    await act(async () => { vi.advanceTimersByTime(400) })
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
  })

  it('a timer re-armed from inside the fired fn is still cleared on unmount', async () => {
    const { result, unmount } = renderHook(() => useResetTimer())
    const again = vi.fn()
    await act(async () => { result.current.after(() => result.current.after(again, 500), 500) })
    await act(async () => { vi.advanceTimersByTime(500) })
    expect(again).not.toHaveBeenCalled()
    // The re-armed timer is still owned by the hook, so unmount must clear it.
    unmount()
    expect(vi.getTimerCount()).toBe(0)
    await act(async () => { vi.advanceTimersByTime(1000) })
    expect(again).not.toHaveBeenCalled()
  })

  it('a re-armed timer fires', async () => {
    const { result } = renderHook(() => useResetTimer())
    const again = vi.fn()
    await act(async () => { result.current.after(() => result.current.after(again, 500), 500) })
    await act(async () => { vi.advanceTimersByTime(1000) })
    expect(again).toHaveBeenCalledTimes(1)
  })

  it('cancel() prevents the pending fn from firing', async () => {
    const { result } = renderHook(() => useResetTimer())
    const fn = vi.fn()
    await act(async () => { result.current.after(fn, 1000) })
    await act(async () => { result.current.cancel() })
    expect(vi.getTimerCount()).toBe(0)
    await act(async () => { vi.advanceTimersByTime(5000) })
    expect(fn).not.toHaveBeenCalled()
  })

  it('cancel() with nothing pending is a no-op', async () => {
    const { result } = renderHook(() => useResetTimer())
    await expect(act(async () => { result.current.cancel() })).resolves.toBeUndefined()
  })

  it('unmount clears the pending timer', async () => {
    const { result, unmount } = renderHook(() => useResetTimer())
    const fn = vi.fn()
    await act(async () => { result.current.after(fn, 1000) })
    expect(vi.getTimerCount()).toBe(1)
    unmount()
    expect(vi.getTimerCount()).toBe(0)
    await act(async () => { vi.advanceTimersByTime(5000) })
    expect(fn).not.toHaveBeenCalled()
  })

  it('returns the same object on every render', () => {
    const { result, rerender } = renderHook(() => useResetTimer())
    const first = result.current
    rerender()
    rerender()
    expect(result.current).toBe(first)
    expect(result.current.after).toBe(first.after)
    expect(result.current.cancel).toBe(first.cancel)
  })

  it('after() called after unmount schedules nothing', async () => {
    const { result, unmount } = renderHook(() => useResetTimer())
    const fn = vi.fn()
    unmount()
    await act(async () => { result.current.after(fn, 1000) })
    expect(vi.getTimerCount()).toBe(0)
    await act(async () => { vi.advanceTimersByTime(5000) })
    expect(fn).not.toHaveBeenCalled()
  })

  it('still schedules and fires under Strict Mode (mount, cleanup, mount)', async () => {
    const { result } = renderHook(() => useResetTimer(), {
      wrapper: React.StrictMode,
    })
    const fn = vi.fn()
    await act(async () => { result.current.after(fn, 1000) })
    expect(vi.getTimerCount()).toBe(1)
    await act(async () => { vi.advanceTimersByTime(1000) })
    expect(fn).toHaveBeenCalledTimes(1)
  })
})
