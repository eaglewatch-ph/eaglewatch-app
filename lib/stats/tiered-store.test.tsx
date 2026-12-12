// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { useTieredStats, type TierPayload } from './tiered-store'

type R = { meta: { x: number }; kpis: { total: number }; sites: string[]; daily: number[]; by_sa: string[] }
type S = 'volume' | 'where' | 'people'

const KEYS: Record<S, readonly (keyof R & string)[]> = {
  volume: ['kpis', 'daily'],
  where: ['sites'],
  people: ['by_sa'],
}
const COMPARE = ['kpis', 'daily'] as const

const VALUE: Record<string, unknown> = {
  meta: { x: 1 }, kpis: { total: 7 }, sites: ['a'], daily: [1, 2], by_sa: ['s'],
}
const payloadFor = (keys: string[], previous = false): TierPayload<R> => ({
  current: Object.fromEntries(keys.map((k) => [k, VALUE[k]])) as Partial<R>,
  previous: previous ? (Object.fromEntries(keys.filter((k) => (COMPARE as readonly string[]).includes(k)).map((k) => [k, VALUE[k]])) as Partial<R>) : null,
})

function setup(opts: { fetchKeys?: (keys: string[]) => Promise<TierPayload<R>>; comparing?: boolean } = {}) {
  const calls: string[][] = []
  const fetchKeys = opts.fetchKeys ?? (async (keys: string[]) => { calls.push([...keys].sort()); return payloadFor(keys, opts.comparing) })
  const spy = async (keys: string[]) => { if (opts.fetchKeys) calls.push([...keys].sort()); return fetchKeys(keys) }
  const hook = renderHook(() => useTieredStats<R, S>({
    initial: { current: { meta: { x: 1 } }, previous: null },
    keysBySection: KEYS,
    fetchKeys: spy,
    compareKeys: COMPARE,
    comparing: opts.comparing ?? false,
    coalesceMs: 150,
  }))
  return { hook, calls }
}

beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }) })
afterEach(() => { vi.useRealTimers() })

describe('useTieredStats', () => {
  it('starts idle and hands out no result for a section whose keys are absent', () => {
    const { hook } = setup()
    expect(hook.result.current.status('volume')).toBe('idle')
    expect(hook.result.current.view('volume')).toBeNull()
  })

  it('coalesces several sections into ONE call', async () => {
    // The whole reason for the queue: every call re-pays the ~136 ms SQL prelude, so
    // eight section calls are slower in total than the single call this replaces.
    const { hook, calls } = setup()
    await act(async () => {
      hook.result.current.request('volume')
      hook.result.current.request('where')
      hook.result.current.request('people')
    })
    expect(calls).toHaveLength(0)
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect(calls).toEqual([['by_sa', 'daily', 'kpis', 'sites']])
    await waitFor(() => expect(hook.result.current.status('where')).toBe('ready'))
  })

  it('never asks twice for a key it already has', async () => {
    const { hook, calls } = setup()
    await act(async () => { hook.result.current.request('volume') })
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    await act(async () => { hook.result.current.request('volume') })
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect(calls).toHaveLength(1)
  })

  it('gates a section on ALL of its keys, never on the first one to arrive', async () => {
    let resolve!: (p: TierPayload<R>) => void
    const { hook } = setup({ fetchKeys: () => new Promise<TierPayload<R>>((r) => { resolve = r }) })
    await act(async () => { hook.result.current.request('volume') })
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect(hook.result.current.status('volume')).toBe('loading')
    await act(async () => { resolve(payloadFor(['kpis'])); await Promise.resolve() })
    // kpis landed, daily did not: still not ready, and still no object handed to a card.
    expect(hook.result.current.view('volume')).toBeNull()
    expect(hook.result.current.status('volume')).not.toBe('ready')
  })

  it('marks only the sections that were waiting on a failed call, and retries', async () => {
    let fail = true
    const { hook } = setup({ fetchKeys: async (keys) => { if (fail) throw new Error('boom'); return payloadFor(keys) } })
    await act(async () => { hook.result.current.request('volume') })
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    await waitFor(() => expect(hook.result.current.status('volume')).toBe('error'))
    expect(hook.result.current.status('where')).toBe('idle')
    fail = false
    await act(async () => { hook.result.current.retry('volume') })
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    await waitFor(() => expect(hook.result.current.status('volume')).toBe('ready'))
  })

  it('discards a response issued before a filter change', async () => {
    // The stale-response guard. Without it a tier answered for the OLD window merges
    // into a page that is already showing a different one, and the numbers disagree.
    let resolve!: (p: TierPayload<R>) => void
    const { hook } = setup({ fetchKeys: () => new Promise<TierPayload<R>>((r) => { resolve = r }) })
    await act(async () => { hook.result.current.request('where') })
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    await act(async () => { hook.result.current.reset({ current: { meta: { x: 2 } }, previous: null }) })
    await act(async () => { resolve(payloadFor(['sites'])); await Promise.resolve() })
    expect(hook.result.current.current.sites).toBeUndefined()
    expect(hook.result.current.current.meta).toEqual({ x: 2 })
  })

  it('re-runs everything already asked for after a filter change', async () => {
    const { hook, calls } = setup()
    await act(async () => { hook.result.current.request('where') })
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    await act(async () => { hook.result.current.reset({ current: { meta: { x: 2 } }, previous: null }) })
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect(calls).toEqual([['sites'], ['sites']])
    await waitFor(() => expect(hook.result.current.status('where')).toBe('ready'))
  })

  it('waits for the compare window too, for the keys previous is read for', async () => {
    const { hook } = setup({ comparing: true })
    await act(async () => { hook.result.current.request('volume') })
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    await waitFor(() => expect(hook.result.current.status('volume')).toBe('ready'))
    expect(hook.result.current.previousOf(['kpis', 'daily'])).not.toBeNull()
    // `sites` is not a compare key, so the previous window never carries it and asking
    // for it must not hand back a half-populated object.
    expect(hook.result.current.previousOf(['sites'])).not.toBeNull()
  })

  it('merges a tier fetched outside the queue without disturbing what is in hand', async () => {
    const { hook, calls } = setup()
    await act(async () => { hook.result.current.merge({ current: { kpis: { total: 7 }, daily: [1] }, previous: null }) })
    await waitFor(() => expect(hook.result.current.status('volume')).toBe('ready'))
    expect(hook.result.current.current.meta).toEqual({ x: 1 })
    expect(calls).toHaveLength(0)
  })
})
