import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'

const fetchCounts = vi.hoisted(() => vi.fn())
vi.mock('../grammar-fetch', () => ({ fetchGrammarPendingCounts: (...a: unknown[]) => fetchCounts(...a) }))
import { useUirPendingCounts } from '../useUirPendingCounts'

const deferred = () => { let resolve!: (v: unknown) => void; let reject!: (e: unknown) => void; const promise = new Promise((res, rej) => { resolve = res; reject = rej }); return { promise, resolve, reject } }
beforeEach(() => { fetchCounts.mockReset(); fetchCounts.mockResolvedValue({ ok: true, data: { a: 2 } }) })

describe('useUirPendingCounts', () => {
  it('disabled ⇒ no call, empty counts, publish is a no-op', async () => {
    const { result } = renderHook(() => useUirPendingCounts(['a'], false))
    await act(async () => { result.current.publish('a', 3) })
    expect(fetchCounts).not.toHaveBeenCalled()
    expect(result.current.counts).toEqual({})
  })
  it('asks once for the first 50 ids and exposes the counts', async () => {
    const ids = Array.from({ length: 70 }, (_, i) => (i === 0 ? 'a' : `x${i}`))
    const { result } = renderHook(() => useUirPendingCounts(ids, true))
    await waitFor(() => expect(result.current.counts).toEqual({ a: 2 }))
    expect(fetchCounts).toHaveBeenCalledTimes(1)
    expect(fetchCounts.mock.calls[0][1]).toHaveLength(50)
  })
  it('a failed fetch shows no chips, never throws', async () => {
    fetchCounts.mockRejectedValue(new Error('net'))
    const { result } = renderHook(() => useUirPendingCounts(['a'], true))
    await act(async () => { await Promise.resolve() })
    expect(result.current.counts).toEqual({})
  })
  it('a batch reply for ids the page has since left is dropped (a stale reply never paints)', async () => {
    const first = deferred()
    fetchCounts.mockImplementationOnce(() => first.promise)
    const { result, rerender } = renderHook(({ ids }) => useUirPendingCounts(ids, true), { initialProps: { ids: ['a'] } })
    fetchCounts.mockResolvedValueOnce({ ok: true, data: { b: 1 } })
    rerender({ ids: ['b'] })
    await waitFor(() => expect(result.current.counts).toEqual({ b: 1 }))
    await act(async () => { first.resolve({ ok: true, data: { a: 9 } }) })
    expect(result.current.counts).toEqual({ b: 1 })
  })

  // ---- Codex review 1, finding 4: request generations ----
  it('a publish made while the (older) batch is still in flight survives the batch landing; other ids take the batch value', async () => {
    const batch = deferred()
    fetchCounts.mockImplementationOnce(() => batch.promise)
    const { result } = renderHook(() => useUirPendingCounts(['a', 'b'], true))
    await act(async () => { result.current.publish('a', 0) })                 // e.g. a decision finished and its count reached the queue first
    expect(result.current.counts).toEqual({ a: 0 })
    await act(async () => { batch.resolve({ ok: true, data: { a: 2, b: 1 } }) })   // the OLDER snapshot says a:2
    expect(result.current.counts).toEqual({ a: 0, b: 1 })
  })
  it('a batch that STARTS after a publish beats it (new rows after a refresh are newer truth)', async () => {
    const { result, rerender } = renderHook(({ ids }) => useUirPendingCounts(ids, true), { initialProps: { ids: ['a'] } })
    await waitFor(() => expect(result.current.counts).toEqual({ a: 2 }))
    await act(async () => { result.current.publish('a', 5) })
    expect(result.current.counts).toEqual({ a: 5 })
    fetchCounts.mockResolvedValueOnce({ ok: true, data: { a: 1, b: 3 } })
    rerender({ ids: ['a', 'b'] })
    await waitFor(() => expect(result.current.counts).toEqual({ a: 1, b: 3 }))
  })
  it('overlapping publishes for one id: the LATER one wins; other ids are untouched', async () => {
    const { result } = renderHook(() => useUirPendingCounts(['a', 'b'], true))
    await waitFor(() => expect(result.current.counts).toEqual({ a: 2 }))
    await act(async () => { result.current.publish('a', 4); result.current.publish('a', 1); result.current.publish('b', 7) })
    expect(result.current.counts).toEqual({ a: 1, b: 7 })
  })

  // ---- Codex plan review 2, finding 3: a SUPERSEDED publish never resurrects ----
  it('publish → NEWER batch says 0 → id set changes → the replacement request is pending, then FAILS: the old publish never comes back', async () => {
    fetchCounts.mockResolvedValueOnce({ ok: true, data: {} })                          // batch 1
    const { result, rerender } = renderHook(({ ids }) => useUirPendingCounts(ids, true), { initialProps: { ids: ['a'] } })
    await act(async () => { await Promise.resolve() })
    await act(async () => { result.current.publish('a', 2) })                                          // a decision/refresh result AFTER batch 1
    expect(result.current.counts).toEqual({ a: 2 })
    fetchCounts.mockResolvedValueOnce({ ok: true, data: { b: 1 } })                    // batch 2 starts AFTER the publish: a is absent = 0
    rerender({ ids: ['a', 'b'] })
    await waitFor(() => expect(result.current.counts).toEqual({ b: 1 }))               // a's publish is RETIRED by the accepted batch
    const batch3 = deferred()
    fetchCounts.mockImplementationOnce(() => batch3.promise)
    rerender({ ids: ['a', 'c'] })                                                       // a stays visible; the next batch is in flight
    expect(result.current.counts).toEqual({})                                           // NOT { a: 2 }
    await act(async () => { batch3.reject(new Error('net')) })                          // the replacement request FAILS
    expect(result.current.counts).toEqual({})                                           // still not { a: 2 }
  })
  it('a publish made AFTER the last accepted batch survives an id-set change whose replacement request fails (it is still the newest truth)', async () => {
    const { result, rerender } = renderHook(({ ids }) => useUirPendingCounts(ids, true), { initialProps: { ids: ['a'] } })
    await waitFor(() => expect(result.current.counts).toEqual({ a: 2 }))
    await act(async () => { result.current.publish('a', 1) })
    fetchCounts.mockRejectedValueOnce(new Error('net'))
    rerender({ ids: ['a', 'b'] })
    await act(async () => { await Promise.resolve() })
    expect(result.current.counts).toEqual({ a: 1 })
  })
  it('disable → enable: publishes made before the disable do not come back, even if the new request fails', async () => {
    const { result, rerender } = renderHook(({ on }) => useUirPendingCounts(['a'], on), { initialProps: { on: true } })
    await waitFor(() => expect(result.current.counts).toEqual({ a: 2 }))
    await act(async () => { result.current.publish('a', 4) })
    rerender({ on: false })
    expect(result.current.counts).toEqual({})
    fetchCounts.mockResolvedValueOnce({ ok: true, data: {} })
    rerender({ on: true })
    await act(async () => { await Promise.resolve() })
    expect(result.current.counts).toEqual({})
    rerender({ on: false })
    fetchCounts.mockRejectedValueOnce(new Error('net'))
    rerender({ on: true })
    await act(async () => { await Promise.resolve() })
    expect(result.current.counts).toEqual({})
  })
  it('disable → enable where the new request FAILS straight away: the pre-disable publish does not come back (needs the clear-on-disable, not just retirement)', async () => {
    const { result, rerender } = renderHook(({ on }) => useUirPendingCounts(['a'], on), { initialProps: { on: true } })
    await waitFor(() => expect(result.current.counts).toEqual({ a: 2 }))
    await act(async () => { result.current.publish('a', 4) })
    rerender({ on: false })
    fetchCounts.mockRejectedValueOnce(new Error('net'))
    rerender({ on: true })
    await act(async () => { await Promise.resolve() })
    expect(result.current.counts).toEqual({})
  })
  it('a publish for an id BEYOND the first 50 (never asked) survives a later batch: retirement is the only ordering mechanism', async () => {
    const ids = ['a', ...Array.from({ length: 59 }, (_, i) => `x${i + 1}`)]            // a + x1..x59: x55 is past the 50-id window
    fetchCounts.mockResolvedValueOnce({ ok: true, data: { a: 2 } })
    const { result, rerender } = renderHook(({ ids }) => useUirPendingCounts(ids, true), { initialProps: { ids } })
    await waitFor(() => expect(result.current.counts).toEqual({ a: 2 }))
    await act(async () => { result.current.publish('x55', 3) })
    fetchCounts.mockResolvedValueOnce({ ok: true, data: { a: 2 } })
    rerender({ ids: [...ids, 'x60'] })                                                     // a NEWER batch starts; it cannot speak for x55
    await waitFor(() => expect(fetchCounts).toHaveBeenCalledTimes(2))
    await act(async () => { await Promise.resolve() })
    expect(result.current.counts).toEqual({ a: 2, x55: 3 })
  })
})
