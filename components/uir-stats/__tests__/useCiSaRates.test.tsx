import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'

const fetchRates = vi.hoisted(() => vi.fn())
vi.mock('@/components/reports/ai-grammar/grammar-fetch', () => ({ fetchCiSaRates: (...a: unknown[]) => fetchRates(...a) }))
import { useCiSaRates } from '../useCiSaRates'

const ROWS = [{ saId: 'sa1', checked: 8, proposed: 5, accepted: 2 }]
beforeEach(() => { fetchRates.mockReset(); fetchRates.mockResolvedValue({ ok: true, data: ROWS }) })

// MUTATIONS (each performed once, then reverted): pass `enabled: true` to useAiRates regardless -> the "off" case red;
// key rows by `guardId` instead of `saId` -> the "byId.get" case red; call fetchCiSaRates without the signal -> the
// AbortSignal expectation red.
describe('useCiSaRates', () => {
  it('disabled ⇒ off and NO request', () => {
    expect(renderHook(() => useCiSaRates('2026-09-01', '2026-09-30', false)).result.current.status).toBe('off')
    expect(fetchRates).not.toHaveBeenCalled()
  })
  it('over 400 days ⇒ too_long and NO request', () => {
    const { result } = renderHook(() => useCiSaRates('2025-01-01', '2026-09-30', true))
    expect(result.current.status).toBe('too_long')
    expect(fetchRates).not.toHaveBeenCalled()
  })
  it('ready ⇒ rows by SA id; the inclusive to is sent as an exclusive bound with an AbortSignal', async () => {
    const { result } = renderHook(() => useCiSaRates('2026-09-01', '2026-09-30', true))
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(fetchRates).toHaveBeenCalledWith({ from: '2026-09-01', toExclusive: '2026-10-01' }, expect.any(AbortSignal))
    expect(result.current.status === 'ready' && result.current.byId.get('sa1')).toMatchObject({ checked: 8, proposed: 5, accepted: 2 })
  })
  it('an { ok: true, data: [] } reply (denied and empty look the same) ⇒ ready with an empty map', async () => {
    fetchRates.mockResolvedValueOnce({ ok: true, data: [] })
    const { result } = renderHook(() => useCiSaRates('2026-09-01', '2026-09-30', true))
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.status === 'ready' && result.current.byId.size).toBe(0)
  })
  it('a server { error } or a rejected fetch ⇒ error', async () => {
    fetchRates.mockResolvedValueOnce({ error: 'nope' })
    const a = renderHook(() => useCiSaRates('2026-09-01', '2026-09-30', true))
    await waitFor(() => expect(a.result.current.status).toBe('error'))
    fetchRates.mockRejectedValueOnce(new Error('net'))
    const b = renderHook(() => useCiSaRates('2026-08-01', '2026-08-31', true))
    await waitFor(() => expect(b.result.current.status).toBe('error'))
  })
})
