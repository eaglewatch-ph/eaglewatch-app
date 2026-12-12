import { describe, it, expect, vi } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { StrictMode } from 'react'
import { useAiRates } from '../useAiRates'

type Row = { id: string; n: number }
const reply = (n: number) => ({ ok: true, data: [{ id: 'a', n }] })

// MUTATION (performed once, then reverted): drop the layout effect that refreshes the latest-function refs -> the
// "uses the latest fetcher/keyOf" case goes red (the first render's functions run for the second range).
describe('useAiRates latest-function refs', () => {
  it('a new inline fetcher/keyOf does not refetch, but the next range change uses the NEWEST ones', async () => {
    const first = vi.fn().mockResolvedValue(reply(1))
    const second = vi.fn().mockResolvedValue(reply(2))
    const { result, rerender } = renderHook(
      (p: { fetcher: typeof first; keyOf: (r: Row) => string; from: string }) =>
        useAiRates<Row>({ fetcher: p.fetcher, keyOf: p.keyOf, from: p.from, to: '2026-09-30', enabled: true }),
      { initialProps: { fetcher: first, keyOf: (r: Row) => `old-${r.id}`, from: '2026-09-01' } },
    )
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(first).toHaveBeenCalledTimes(1)

    // Same range, brand-new inline functions: no new request.
    rerender({ fetcher: second, keyOf: (r: Row) => `new-${r.id}`, from: '2026-09-01' })
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).not.toHaveBeenCalled()

    // Range change: the newest functions run.
    rerender({ fetcher: second, keyOf: (r: Row) => `new-${r.id}`, from: '2026-08-01' })
    await waitFor(() => expect(second).toHaveBeenCalledTimes(1))
    expect(first).toHaveBeenCalledTimes(1)
    await waitFor(() => {
      expect(result.current.status === 'ready' && result.current.byId.get('new-a')).toMatchObject({ n: 2 })
    })
  })

  it('under StrictMode the fetch still sees the render functions (refs are set before the passive effect)', async () => {
    const fetcher = vi.fn().mockResolvedValue(reply(3))
    const { result } = renderHook(
      () => useAiRates<Row>({ fetcher, keyOf: (r) => r.id, from: '2026-09-01', to: '2026-09-30', enabled: true }),
      { wrapper: StrictMode },
    )
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(fetcher).toHaveBeenCalled()
    expect(result.current.status === 'ready' && result.current.byId.get('a')).toMatchObject({ n: 3 })
  })
})
