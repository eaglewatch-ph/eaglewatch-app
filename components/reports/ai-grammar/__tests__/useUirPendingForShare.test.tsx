import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'

// The share dialog's lookup (3d-1 Task 8, U9): counts ROUTE only (never the review route), never throws, bounded to 4 s,
// aborted when the dialog closes or unmounts.
const fetchCounts = vi.hoisted(() => vi.fn())
vi.mock('../grammar-fetch', () => ({ fetchGrammarPendingCounts: (...a: unknown[]) => fetchCounts(...a), fetchGrammarReview: vi.fn() }))

import { useUirPendingForShare } from '../useUirPendingForShare'

const hang = (_k: string, _ids: string[], signal?: AbortSignal) =>
  new Promise((_res, rej) => signal?.addEventListener('abort', () => rej(new Error('aborted'))))

beforeEach(() => { fetchCounts.mockReset(); fetchCounts.mockResolvedValue({ ok: true, data: { u1: 2 } }) })
afterEach(() => { vi.useRealTimers() })

describe('useUirPendingForShare', () => {
  // MUTATION: ignore `enabled` -> a request is made while disabled -> red.
  it('disabled ⇒ null and NO request', async () => {
    const { result } = renderHook(() => useUirPendingForShare('u1', false))
    await act(async () => { await Promise.resolve() })
    expect(result.current).toBeNull()
    expect(fetchCounts).not.toHaveBeenCalled()
  })
  it('enabled ⇒ asks the uir counts route once for that id and returns the suggestion count', async () => {
    const { result } = renderHook(() => useUirPendingForShare('u1', true))
    await waitFor(() => expect(result.current).toBe(2))
    expect(fetchCounts).toHaveBeenCalledTimes(1)
    expect(fetchCounts).toHaveBeenCalledWith('uir', ['u1'], expect.anything())
  })
  // MUTATION: return `suggestions` without the `> 0` check -> 0 comes back instead of null -> red.
  it('zero suggestions ⇒ null', async () => {
    fetchCounts.mockResolvedValue({ ok: true, data: {} })
    const { result } = renderHook(() => useUirPendingForShare('u1', true))
    await waitFor(() => expect(fetchCounts).toHaveBeenCalledTimes(1))
    await act(async () => { await Promise.resolve() })
    expect(result.current).toBeNull()
  })
  it.each([
    ['a refusal ({ok:false})', () => fetchCounts.mockResolvedValue({ ok: false, error: 'denied' })],
    ['a rejected call', () => fetchCounts.mockRejectedValue(new Error('net'))],
  ])('%s ⇒ null, never a throw', async (_n, arrange) => {
    arrange()
    const { result } = renderHook(() => useUirPendingForShare('u1', true))
    await waitFor(() => expect(fetchCounts).toHaveBeenCalledTimes(1))
    await act(async () => { await Promise.resolve() })
    expect(result.current).toBeNull()
  })
  it('a call that hangs past 4 s ⇒ null (aborted by the timeout)', async () => {
    vi.useFakeTimers()
    fetchCounts.mockImplementation(hang)
    const { result } = renderHook(() => useUirPendingForShare('u1', true))
    await act(async () => { await vi.advanceTimersByTimeAsync(3900) })
    expect(fetchCounts.mock.calls[0][2].aborted).toBe(false)
    await act(async () => { await vi.advanceTimersByTimeAsync(300) })
    expect(fetchCounts.mock.calls[0][2].aborted).toBe(true)
    expect(result.current).toBeNull()
  })
  // MUTATION: drop the abort on cleanup -> the signal is still live after unmount -> red.
  it('unmount aborts the in-flight lookup and a late reply is ignored', async () => {
    let release!: (v: unknown) => void
    fetchCounts.mockImplementation((_k: string, _i: string[], signal?: AbortSignal) => { void signal; return new Promise((r) => { release = r }) })
    const { result, unmount } = renderHook(() => useUirPendingForShare('u1', true))
    await waitFor(() => expect(fetchCounts).toHaveBeenCalledTimes(1))
    unmount()
    expect(fetchCounts.mock.calls[0][2].aborted).toBe(true)
    await act(async () => { release({ ok: true, data: { u1: 5 } }) })
    expect(result.current).toBeNull()
  })
  // MUTATION: keep the old number when `enabled` flips off and back on -> the stale 2 shows while the new lookup is pending -> red.
  it('close then re-open forgets the old number until the new lookup answers (never two numbers)', async () => {
    const { result, rerender } = renderHook(({ on }) => useUirPendingForShare('u1', on), { initialProps: { on: true } })
    await waitFor(() => expect(result.current).toBe(2))
    rerender({ on: false })
    expect(result.current).toBeNull()
    fetchCounts.mockImplementation(hang)
    rerender({ on: true })
    expect(result.current).toBeNull()
    expect(fetchCounts).toHaveBeenCalledTimes(2)
  })
  it('another UIR never shows the previous one’s count', async () => {
    const { result, rerender } = renderHook(({ id }) => useUirPendingForShare(id, true), { initialProps: { id: 'u1' } })
    await waitFor(() => expect(result.current).toBe(2))
    fetchCounts.mockImplementation(hang)
    rerender({ id: 'u2' })
    expect(result.current).toBeNull()
  })
})
