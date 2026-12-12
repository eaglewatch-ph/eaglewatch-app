// components/admin/__tests__/useNewRowsSignal.stale.test.tsx
//
// The `stale` flag returned by useNewRowsSignal.
//
// The subtle half is the RESOLVES-WITH-NULL path. Roughly half the call sites
// build their countFn on the browser Supabase client, which resolves with
// `{ error }` instead of throwing — so the backoff loop records a clean
// success and stays perfectly healthy while every reading is a failure. That
// asymmetry is the same one behind Sentry EWIAPP-D, just pointing the other
// way, and tracking only rejections would leave those pages permanently
// claiming to be live.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { renderHook, act, cleanup } from '@testing-library/react'
import { useNewRowsSignal } from '../useNewRowsSignal'
import { POLL_BASE_MS } from '@/lib/ui/poll-health'

vi.mock('@/lib/monitoring/sentry-lazy', () => ({
  captureExceptionLazy: vi.fn().mockResolvedValue(undefined),
}))

/** Let the immediate seed attempt settle. */
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0) })
/** Advance to the next scheduled attempt (`mult` × the base cadence). */
const step = (mult: number) => act(async () => { await vi.advanceTimersByTimeAsync(POLL_BASE_MS * mult) })

beforeEach(() => {
  vi.useFakeTimers()
  Object.defineProperty(document, 'hidden', { value: false, configurable: true })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('useNewRowsSignal — stale', () => {
  it('is not stale while readings succeed', async () => {
    const countFn = vi.fn().mockResolvedValue(4)
    const { result } = renderHook(() => useNewRowsSignal(countFn))
    await settle()
    await step(1)
    expect(result.current.stale).toBe(false)
  })

  it('goes stale after two REJECTED readings', async () => {
    const countFn = vi.fn().mockRejectedValue(new Error('stale action id'))
    const { result } = renderHook(() => useNewRowsSignal(countFn))

    await settle() // failure 1
    expect(result.current.stale).toBe(false)

    await step(2) // failure 2
    expect(result.current.stale).toBe(true)
  })

  it('goes stale after two NULL readings — the supabase-js shape', async () => {
    // Never rejects, so the backoff loop stays healthy throughout and its
    // cadence never changes. Without the reading-level fold this hook would
    // report `stale: false` forever here.
    const countFn = vi.fn().mockResolvedValue(null)
    const { result } = renderHook(() => useNewRowsSignal(countFn))

    await settle() // null 1
    expect(result.current.stale).toBe(false)

    await step(1) // null 2 — cadence is still the base one
    expect(result.current.stale).toBe(true)
  })

  it('tolerates a single null between good readings', async () => {
    const countFn = vi.fn()
      .mockResolvedValueOnce(4)
      .mockResolvedValueOnce(null)
      .mockResolvedValue(4)
    const { result } = renderHook(() => useNewRowsSignal(countFn))
    await settle()
    await step(1)
    await step(1)
    expect(result.current.stale).toBe(false)
  })

  it('clears once a real reading comes back', async () => {
    const countFn = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValue(4)
    const { result } = renderHook(() => useNewRowsSignal(countFn))
    await settle()
    await step(1)
    expect(result.current.stale).toBe(true)

    await step(1)
    expect(result.current.stale).toBe(false)
  })

  it('leaves newCount at 0 while stale — which is exactly why stale must show', async () => {
    // foldSignal treats a failed reading as "unchanged", so a dead poller
    // produces a confident-looking zero rather than a frozen number. The UI
    // has nothing to grey out; it has to say something instead.
    const countFn = vi.fn().mockResolvedValue(null)
    const { result } = renderHook(() => useNewRowsSignal(countFn))
    await settle()
    await step(1)
    expect(result.current.stale).toBe(true)
    expect(result.current.newCount).toBe(0)
  })

  it('still reports new rows normally when healthy', async () => {
    const countFn = vi.fn().mockResolvedValueOnce(4).mockResolvedValue(6)
    const { result } = renderHook(() => useNewRowsSignal(countFn))
    await settle() // seeds the baseline at 4
    await step(1)
    expect(result.current.newCount).toBe(2)
    expect(result.current.stale).toBe(false)
  })
})
