import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  acquireResendSlot,
  fetchResendWithRetry,
  _resetResendSlotForTests,
} from '../resend-limiter'

function resendResponse(status: number, retryAfter?: string): Response {
  return new Response(status === 429 ? '{"name":"rate_limit_exceeded"}' : '{"id":"msg1"}', {
    status,
    headers: retryAfter ? { 'retry-after': retryAfter } : {},
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  _resetResendSlotForTests()
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('acquireResendSlot', () => {
  it('paces concurrent callers at the configured gap (default 8/s = 125ms)', async () => {
    const grants: number[] = []
    const start = Date.now()
    const all = Promise.all(
      Array.from({ length: 4 }, () =>
        acquireResendSlot().then(() => grants.push(Date.now() - start)),
      ),
    )
    await vi.advanceTimersByTimeAsync(1000)
    await all
    expect(grants).toEqual([0, 125, 250, 375])
  })

  it('does not carry stale slots after idle time', async () => {
    await acquireResendSlot()
    await vi.advanceTimersByTimeAsync(10_000)
    const start = Date.now()
    let granted = -1
    const p = acquireResendSlot().then(() => { granted = Date.now() - start })
    await vi.advanceTimersByTimeAsync(0)
    await p
    expect(granted).toBe(0)
  })
})

describe('fetchResendWithRetry', () => {
  it('passes a successful response straight through', async () => {
    const fetchMock = vi.fn(async () => resendResponse(200))
    vi.stubGlobal('fetch', fetchMock)
    const p = fetchResendWithRetry('https://api.resend.com/emails', { method: 'POST' })
    await vi.advanceTimersByTimeAsync(0)
    const res = await p
    expect(res.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('retries a 429 honoring Retry-After, then succeeds', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(resendResponse(429, '2'))
      .mockResolvedValueOnce(resendResponse(200))
    vi.stubGlobal('fetch', fetchMock)
    const p = fetchResendWithRetry('https://api.resend.com/emails', { method: 'POST' })
    await vi.advanceTimersByTimeAsync(2500)
    const res = await p
    expect(res.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('retries with exponential backoff when no Retry-After header', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(resendResponse(429))
      .mockResolvedValueOnce(resendResponse(429))
      .mockResolvedValueOnce(resendResponse(200))
    vi.stubGlobal('fetch', fetchMock)
    const p = fetchResendWithRetry('https://api.resend.com/emails', { method: 'POST' })
    // waits ≤ 1s+jitter then ≤ 2s+jitter (+ pacing gaps) — 5s covers it
    await vi.advanceTimersByTimeAsync(5000)
    const res = await p
    expect(res.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('gives up after 4 attempts and returns the final 429', async () => {
    const fetchMock = vi.fn(async () => resendResponse(429, '1'))
    vi.stubGlobal('fetch', fetchMock)
    const p = fetchResendWithRetry('https://api.resend.com/emails', { method: 'POST' })
    await vi.advanceTimersByTimeAsync(10_000)
    const res = await p
    expect(res.status).toBe(429)
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('does NOT retry 5xx (send may have been accepted — retry could double-deliver)', async () => {
    const fetchMock = vi.fn(async () => resendResponse(500))
    vi.stubGlobal('fetch', fetchMock)
    const p = fetchResendWithRetry('https://api.resend.com/emails', { method: 'POST' })
    await vi.advanceTimersByTimeAsync(0)
    const res = await p
    expect(res.status).toBe(500)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('propagates network throws unchanged', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed') }))
    const p = fetchResendWithRetry('https://api.resend.com/emails', { method: 'POST' })
    // attach the rejection expectation before advancing timers
    const assertion = expect(p).rejects.toThrow('fetch failed')
    await vi.advanceTimersByTimeAsync(0)
    await assertion
  })

  // #2915: a Critical Incident send that holds the incident's send claim must stop before its lease ends.
  it('notAfter: a 429 whose Retry-After would cross it returns that 429 without a second fetch (and never sleeps past it)', async () => {
    const fetchMock = vi.fn(async () => resendResponse(429, '600'))
    vi.stubGlobal('fetch', fetchMock)
    const p = fetchResendWithRetry('https://api.resend.com/emails', { method: 'POST' }, { notAfter: Date.now() + 60_000 })
    await vi.advanceTimersByTimeAsync(0)
    const res = await p
    expect(res.status).toBe(429)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
  it('notAfter: a retry that fits is made; the next Retry-After sleep that would cross it ends in the last 429, not a third fetch', async () => {
    const fetchMock = vi.fn(async () => resendResponse(429, '5'))
    vi.stubGlobal('fetch', fetchMock)
    const p = fetchResendWithRetry('https://api.resend.com/emails', { method: 'POST' }, { notAfter: Date.now() + 8_000 })
    await vi.advanceTimersByTimeAsync(20_000)
    expect((await p).status).toBe(429)
    expect(fetchMock).toHaveBeenCalledTimes(2) // the first 5 s sleep fits (now+5 < notAfter); the second would end past it
  })
  it('notAfter already passed before the first attempt: throws, no provider call', async () => {
    const fetchMock = vi.fn(async () => resendResponse(200))
    vi.stubGlobal('fetch', fetchMock)
    const p = fetchResendWithRetry('https://api.resend.com/emails', { method: 'POST' }, { notAfter: Date.now() - 1 })
    const assertion = expect(p).rejects.toThrow(/deadline/)
    await vi.advanceTimersByTimeAsync(0)
    await assertion
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('attemptTimeoutMs gives each provider fetch an abort signal; without it the init is passed untouched', async () => {
    const fetchMock = vi.fn(async () => resendResponse(200))
    vi.stubGlobal('fetch', fetchMock)
    const p1 = fetchResendWithRetry('https://api.resend.com/emails', { method: 'POST' }, { attemptTimeoutMs: 30_000 })
    await vi.advanceTimersByTimeAsync(0)
    await p1
    expect((fetchMock.mock.calls[0] as unknown[])[1]).toMatchObject({ signal: expect.any(AbortSignal) })
    const p2 = fetchResendWithRetry('https://api.resend.com/emails', { method: 'POST' })
    await vi.advanceTimersByTimeAsync(200)
    await p2
    expect((fetchMock.mock.calls[1] as unknown[])[1]).toEqual({ method: 'POST' })
  })
})
