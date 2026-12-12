import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'

// The counts are a route-handler fetch now (3a Codex C1), not a Server Action, so a
// send from the queue sheet never waits behind them. `getGrammarPendingCounts` is
// the stand-in for what the SERVER answers; the fetch stub forwards each POST to it.
const getGrammarPendingCounts = vi.hoisted(() => vi.fn())
const fetchMock = vi.hoisted(() => vi.fn())

import { useCiPendingCount } from '../useCiPendingCount'

beforeEach(() => {
  vi.clearAllMocks()
  fetchMock.mockImplementation(async (url: string, init: { body: string }) => {
    expect(url).toBe('/api/ai-grammar/pending-counts')
    const { kind, ids } = JSON.parse(init.body)
    return new Response(JSON.stringify(await getGrammarPendingCounts(kind, ids)), { status: 200 })
  })
  vi.stubGlobal('fetch', fetchMock)
  getGrammarPendingCounts.mockImplementation(async (_k: string, ids: string[]) => ({ ok: true, data: { [ids[0]]: ids[0] === 'a' ? 3 : 1 } }))
})

afterEach(() => { vi.unstubAllGlobals() })

describe('useCiPendingCount', () => {
  it('returns the count for the open report', async () => {
    const { result } = renderHook(() => useCiPendingCount('a', true))
    await waitFor(() => expect(result.current).toBe(3))
    expect(getGrammarPendingCounts).toHaveBeenCalledWith('ci', ['a'])
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/json' } })
  })
  it('a non-2xx reply (even with a parseable count body) or an unparseable one means 0 (no nudge), never a throw', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: { a: 3 } }), { status: 500 }))
    const { result } = renderHook(() => useCiPendingCount('a', true))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    await act(async () => { await Promise.resolve() })
    expect(result.current).toBe(0)
    fetchMock.mockResolvedValueOnce(new Response('<html>login</html>', { status: 200 }))
    const r2 = renderHook(() => useCiPendingCount('b', true))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    await act(async () => { await Promise.resolve() })
    expect(r2.result.current).toBe(0)
  })
  it('a count request that never answers leaves the hook at 0 and only ever uses fetch (nothing joins the Server Action queue)', () => {
    fetchMock.mockImplementation(() => new Promise(() => {}))
    const { result } = renderHook(() => useCiPendingCount('a', true))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(result.current).toBe(0)
  })
  it('disabled (non-admin / not resolved) never calls the server', () => {
    const { result } = renderHook(() => useCiPendingCount('a', false))
    expect(result.current).toBe(0)
    expect(getGrammarPendingCounts).not.toHaveBeenCalled()
  })
  it("switching reports never shows the previous report's count", async () => {
    let resolveB: (v: unknown) => void = () => {}
    const seen: number[] = [] // every render, incl. the one before the effect clears state
    const { result, rerender } = renderHook(({ id }) => { const n = useCiPendingCount(id, true); seen.push(n); return n }, { initialProps: { id: 'a' } })
    await waitFor(() => expect(result.current).toBe(3))
    getGrammarPendingCounts.mockImplementationOnce(() => new Promise((r) => { resolveB = r }))
    seen.length = 0
    rerender({ id: 'b' })
    expect(result.current).toBe(0)
    expect(seen).not.toContain(3)
    resolveB({ ok: true, data: { b: 1 } })
    await waitFor(() => expect(result.current).toBe(1))
  })
  it('a failed or refused call means 0 (no nudge), never a throw', async () => {
    getGrammarPendingCounts.mockRejectedValueOnce(new Error('deploy'))
    const { result } = renderHook(() => useCiPendingCount('a', true))
    await waitFor(() => expect(getGrammarPendingCounts).toHaveBeenCalled())
    expect(result.current).toBe(0)
    getGrammarPendingCounts.mockResolvedValueOnce({ error: 'Unknown report.' })
    const r2 = renderHook(() => useCiPendingCount('b', true))
    await waitFor(() => expect(getGrammarPendingCounts).toHaveBeenCalledTimes(2))
    expect(r2.result.current).toBe(0)
  })
  it('a late reply for the previous report cannot overwrite the current one', async () => {
    let resolveA: (v: unknown) => void = () => {}
    getGrammarPendingCounts.mockImplementationOnce(() => new Promise((r) => { resolveA = r }))
    const { result, rerender } = renderHook(({ id }) => useCiPendingCount(id, true), { initialProps: { id: 'a' } })
    rerender({ id: 'b' })
    await waitFor(() => expect(result.current).toBe(1))
    await act(async () => { resolveA({ ok: true, data: { a: 3 } }) })
    expect(result.current).toBe(1)
  })
  it('re-enabling (resolved -> unresolved -> resolved) never shows the old count while the re-fetch is pending', async () => {
    const { result, rerender } = renderHook(({ on }) => useCiPendingCount('a', on), { initialProps: { on: true } })
    await waitFor(() => expect(result.current).toBe(3))
    rerender({ on: false })
    expect(result.current).toBe(0)
    getGrammarPendingCounts.mockImplementationOnce(() => new Promise(() => {}))
    rerender({ on: true })
    await waitFor(() => expect(getGrammarPendingCounts).toHaveBeenCalledTimes(2))
    expect(result.current).toBe(0)
  })
  it('going back to a report (a -> b -> a) with a pending re-fetch shows 0, not the first count', async () => {
    const { result, rerender } = renderHook(({ id }) => useCiPendingCount(id, true), { initialProps: { id: 'a' } })
    await waitFor(() => expect(result.current).toBe(3))
    getGrammarPendingCounts.mockImplementation(() => new Promise(() => {}))
    rerender({ id: 'b' })
    rerender({ id: 'a' })
    await waitFor(() => expect(getGrammarPendingCounts).toHaveBeenCalledTimes(3))
    expect(result.current).toBe(0)
  })
})
