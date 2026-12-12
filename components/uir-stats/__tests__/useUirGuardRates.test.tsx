import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, waitFor, act } from '@testing-library/react'

const fetchRates = vi.hoisted(() => vi.fn())
vi.mock('@/components/reports/ai-grammar/grammar-fetch', () => ({ fetchUirGuardRates: (...a: unknown[]) => fetchRates(...a) }))
import { useUirGuardRates } from '../useUirGuardRates'

const ROWS = [{ guardId: 'g1', checked: 6, proposed: 3, accepted: 1 }]
beforeEach(() => { fetchRates.mockReset(); fetchRates.mockResolvedValue({ ok: true, data: ROWS }) })

describe('useUirGuardRates', () => {
  it('disabled or invalid ⇒ off, no request', () => {
    expect(renderHook(() => useUirGuardRates('2026-09-01', '2026-09-30', false)).result.current.status).toBe('off')
    expect(renderHook(() => useUirGuardRates('', '', true)).result.current.status).toBe('off')
    expect(fetchRates).not.toHaveBeenCalled()
  })
  it('sends the INCLUSIVE to as an exclusive bound and exposes rows by guard', async () => {
    const { result } = renderHook(() => useUirGuardRates('2026-09-01', '2026-09-30', true))
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(fetchRates).toHaveBeenCalledWith({ from: '2026-09-01', toExclusive: '2026-10-01' }, expect.any(AbortSignal))
    expect(result.current.status === 'ready' && result.current.byGuard.get('g1')).toMatchObject({ checked: 6 })
  })
  it('over 400 days ⇒ too_long and NO request', () => {
    const { result } = renderHook(() => useUirGuardRates('2025-01-01', '2026-09-30', true))
    expect(result.current.status).toBe('too_long')
    expect(fetchRates).not.toHaveBeenCalled()
  })
  it('a server {error} or a rejected fetch ⇒ error', async () => {
    fetchRates.mockResolvedValueOnce({ error: 'nope' })
    const a = renderHook(() => useUirGuardRates('2026-09-01', '2026-09-30', true))
    await waitFor(() => expect(a.result.current.status).toBe('error'))
    fetchRates.mockRejectedValueOnce(new Error('net'))
    const b = renderHook(() => useUirGuardRates('2026-08-01', '2026-08-31', true))
    await waitFor(() => expect(b.result.current.status).toBe('error'))
  })
  it('a late reply for a range the page has left is dropped: the CURRENT range stays ready with its own rows', async () => {
    let release!: (v: unknown) => void
    fetchRates.mockImplementationOnce(() => new Promise((r) => { release = r }))
    const { result, rerender } = renderHook(({ to }) => useUirGuardRates('2026-09-01', to, true), { initialProps: { to: '2026-09-30' } })
    fetchRates.mockResolvedValueOnce({ ok: true, data: [{ guardId: 'g2', checked: 9, proposed: 1, accepted: 0 }] })
    rerender({ to: '2026-09-15' })
    await waitFor(() => expect(result.current.status === 'ready' && result.current.byGuard.has('g2')).toBe(true))
    await act(async () => { release({ ok: true, data: ROWS }) })
    // still the NEW range's rows — not 'loading' (which a late old-range reply would cause) and not g1
    expect(result.current.status).toBe('ready')
    expect(result.current.status === 'ready' && result.current.byGuard.has('g2')).toBe(true)
    expect(result.current.status === 'ready' && result.current.byGuard.has('g1')).toBe(false)
  })
})

// MUTATION: remove `ctl.abort()` from the effect cleanup in useAiRates -> the StrictMode + unmount tests go red.
// MUTATION: swallow ALL fetch errors in the catch (not just aborted ones) -> the non-abort rejection test goes red.
describe('useUirGuardRates abort (U6)', () => {
  type Call = { range: unknown; signal: AbortSignal; resolve: (v: unknown) => void; reject: (e: unknown) => void }
  let calls: Call[]
  let errSpy: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    calls = []
    fetchRates.mockImplementation((range: unknown, signal: AbortSignal) => new Promise((resolve, reject) => { calls.push({ range, signal, resolve, reject }) }))
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => { errSpy.mockRestore() })

  it('StrictMode: the first request is aborted and only the second lands', async () => {
    const states: string[] = []
    const { result } = renderHook(() => { const r = useUirGuardRates('2026-09-01', '2026-09-30', true); states.push(r.status); return r }, { wrapper: React.StrictMode })
    expect(calls).toHaveLength(2)
    expect(calls[0].signal.aborted).toBe(true)
    expect(calls[1].signal.aborted).toBe(false)
    // the aborted first request rejects like a real fetch does; resolving it with data A would also be ignored
    await act(async () => { calls[0].reject(new DOMException('x', 'AbortError')) })
    expect(result.current.status).toBe('loading')
    await act(async () => { calls[0].resolve({ ok: true, data: [{ guardId: 'A', checked: 1, proposed: 1, accepted: 0 }] }) })
    expect(result.current.status).toBe('loading')
    await act(async () => { calls[1].resolve({ ok: true, data: [{ guardId: 'B', checked: 2, proposed: 1, accepted: 0 }] }) })
    expect(result.current.status === 'ready' && [...result.current.byGuard.keys()]).toEqual(['B'])
    expect(states).not.toContain('error')
  })

  // The old title also claimed a late reply "causes no state update", asserted through a console.error spy: React 19 no longer warns on a
  // state update after unmount, so that assertion could never fail. Only the observable part is kept (the signal), which bites.
  // MUTATION: remove `ctl.abort()` from the effect cleanup in useAiRates -> red (signal.aborted stays false after unmount).
  it('unmount aborts the in-flight request', () => {
    const { unmount } = renderHook(() => useUirGuardRates('2026-09-01', '2026-09-30', true))
    expect(calls).toHaveLength(1)
    expect(calls[0].signal.aborted).toBe(false)
    unmount()
    expect(calls[0].signal.aborted).toBe(true)
  })

  it('a range change aborts the old request', async () => {
    const { rerender } = renderHook(({ to }) => useUirGuardRates('2026-09-01', to, true), { initialProps: { to: '2026-09-30' } })
    rerender({ to: '2026-09-15' })
    expect(calls).toHaveLength(2)
    expect(calls[0].signal.aborted).toBe(true)
    expect(calls[1].signal.aborted).toBe(false)
  })

  it('a non-abort rejection still reports error', async () => {
    const { result } = renderHook(() => useUirGuardRates('2026-09-01', '2026-09-30', true))
    await act(async () => { calls[0].reject(new Error('net')) })
    expect(result.current.status).toBe('error')
  })
})
