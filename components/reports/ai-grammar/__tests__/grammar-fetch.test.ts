import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fetchUirGuardRates, fetchCiSaRates } from '../grammar-fetch'

const fetchMock = vi.fn()
beforeEach(() => {
  fetchMock.mockReset()
  fetchMock.mockResolvedValue({ ok: true, redirected: false, status: 200, json: async () => ({ ok: true, data: [] }) })
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => { vi.unstubAllGlobals() })

describe('fetchUirGuardRates', () => {
  // MUTATION: stop passing `signal` to postJson in fetchUirGuardRates -> red.
  it('passes the AbortSignal through to fetch', async () => {
    const ctl = new AbortController()
    await fetchUirGuardRates({ from: '2026-09-01', toExclusive: '2026-10-01' }, ctl.signal)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe('/api/ai-grammar/uir-rates')
    expect(fetchMock.mock.calls[0][1].signal).toBe(ctl.signal)
  })
  it('the signal is optional', async () => {
    await expect(fetchUirGuardRates({ from: '2026-09-01', toExclusive: '2026-10-01' })).resolves.toEqual({ ok: true, data: [] })
    expect(fetchMock.mock.calls[0][1].signal).toBeUndefined()
  })
  // The fetch mock honours init.signal like the real one: it rejects with an AbortError ONLY when the signal it was given is aborted
  // (otherwise it resolves), so the rejection proves the signal actually reached fetch.
  // MUTATION: stop passing `signal` to postJson in fetchUirGuardRates -> red (the request resolves instead of rejecting).
  it('an aborted fetch rejects (the hook ignores it)', async () => {
    const ctl = new AbortController()
    fetchMock.mockImplementationOnce((_url: string, init?: { signal?: AbortSignal }) =>
      init?.signal?.aborted
        ? Promise.reject(new DOMException('aborted', 'AbortError'))
        : Promise.resolve({ ok: true, redirected: false, status: 200, json: async () => ({ ok: true, data: [] }) }))
    ctl.abort()
    await expect(fetchUirGuardRates({ from: '2026-09-01', toExclusive: '2026-10-01' }, ctl.signal)).rejects.toThrow()
  })
})

describe('fetchCiSaRates', () => {
  // MUTATION: stop passing `signal` to postJson in fetchCiSaRates -> red.
  it('posts to /ci-rates and passes the AbortSignal through to fetch', async () => {
    const ctl = new AbortController()
    await fetchCiSaRates({ from: '2026-09-01', toExclusive: '2026-10-01' }, ctl.signal)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe('/api/ai-grammar/ci-rates')
    expect(fetchMock.mock.calls[0][1].signal).toBe(ctl.signal)
  })
  it('the signal is optional', async () => {
    await expect(fetchCiSaRates({ from: '2026-09-01', toExclusive: '2026-10-01' })).resolves.toEqual({ ok: true, data: [] })
    expect(fetchMock.mock.calls[0][1].signal).toBeUndefined()
  })
  // MUTATION: stop passing `signal` to postJson in fetchCiSaRates -> red (the request resolves instead of rejecting).
  it('an aborted fetch rejects (the hook ignores it)', async () => {
    const ctl = new AbortController()
    fetchMock.mockImplementationOnce((_url: string, init?: { signal?: AbortSignal }) =>
      init?.signal?.aborted
        ? Promise.reject(new DOMException('aborted', 'AbortError'))
        : Promise.resolve({ ok: true, redirected: false, status: 200, json: async () => ({ ok: true, data: [] }) }))
    ctl.abort()
    await expect(fetchCiSaRates({ from: '2026-09-01', toExclusive: '2026-10-01' }, ctl.signal)).rejects.toThrow()
  })
  it('an unexpected reply shape rejects', async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, redirected: false, status: 200, json: async () => ({ nope: 1 }) })
    await expect(fetchCiSaRates({ from: '2026-09-01', toExclusive: '2026-10-01' })).rejects.toThrow('Unexpected AI grammar reply')
  })
})
