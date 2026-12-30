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
  // Failure caught (R1-B7): with the pacing gate backed up, a send close to its deadline reserved a slot and slept for seconds before finding out it was too late (holding the slot too).
  it('notAfter earlier than the next free slot: no slot is reserved, nothing sleeps, no provider call', async () => {
    for (let i = 0; i < 48; i += 1) void acquireResendSlot()   // the gate is booked ~6 s ahead
    const fetchMock = vi.fn(async () => resendResponse(200))
    vi.stubGlobal('fetch', fetchMock)
    const p = fetchResendWithRetry('https://api.resend.com/emails', { method: 'POST' }, { notAfter: Date.now() + 5_000 })
    const assertion = expect(p).rejects.toThrow(/deadline/)
    await vi.advanceTimersByTimeAsync(0)   // settles without any timer advancing
    await assertion
    expect(fetchMock).not.toHaveBeenCalled()
    // the refused send left no slot behind: the next caller gets the slot right after the 48 booked ones (48 x 125 ms), not one gap later
    const start = Date.now()
    let granted = -1
    const next = acquireResendSlot().then(() => { granted = Date.now() - start })
    await vi.advanceTimersByTimeAsync(6_000)
    await next
    expect(granted).toBe(6_000)
  })
  it('attemptTimeoutMs gives each provider fetch an abort signal at the stated length', async () => {
    const fetchMock = vi.fn(async () => resendResponse(200))
    vi.stubGlobal('fetch', fetchMock)
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
    const p1 = fetchResendWithRetry('https://api.resend.com/emails', { method: 'POST' }, { attemptTimeoutMs: 30_000 })
    await vi.advanceTimersByTimeAsync(0)
    await p1
    expect((fetchMock.mock.calls[0] as unknown[])[1]).toMatchObject({ signal: expect.any(AbortSignal) })
    expect(timeoutSpy).toHaveBeenCalledWith(30_000)
    timeoutSpy.mockRestore()
  })

  // #3208: a send with no bound of its own (every sendEmail caller) must not outlive a 60-s cron route.
  it('no bounds: a Retry-After longer than the 10 s cap is not slept; the 429 comes back after ONE fetch', async () => {
    const fetchMock = vi.fn(async () => resendResponse(429, '120'))
    vi.stubGlobal('fetch', fetchMock)
    const p = fetchResendWithRetry('https://api.resend.com/emails', { method: 'POST' })
    await vi.advanceTimersByTimeAsync(0)
    expect((await p).status).toBe(429)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
  it('no bounds: a Retry-After at the cap is still waited and retried', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(resendResponse(429, '10')).mockResolvedValueOnce(resendResponse(200))
    vi.stubGlobal('fetch', fetchMock)
    const p = fetchResendWithRetry('https://api.resend.com/emails', { method: 'POST' })
    await vi.advanceTimersByTimeAsync(10_500)
    expect((await p).status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
  it('explicit notAfter: a Retry-After above the unbounded cap still sleeps when it fits before the deadline (incident path unchanged)', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(resendResponse(429, '30')).mockResolvedValueOnce(resendResponse(200))
    vi.stubGlobal('fetch', fetchMock)
    const p = fetchResendWithRetry('https://api.resend.com/emails', { method: 'POST' }, { notAfter: Date.now() + 120_000 })
    await vi.advanceTimersByTimeAsync(31_000)
    expect((await p).status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
  it('no bounds: each provider fetch aborts after 20 s, so a hung connection cannot outlive the route', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      // A hung provider: only the abort signal ends this call.
      return new Promise<Response>((_res, rej) => init?.signal?.addEventListener('abort', () => rej(new Error('aborted'))))
    })
    vi.stubGlobal('fetch', fetchMock)
    const ac = new AbortController()
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(ac.signal)
    const p = fetchResendWithRetry('https://api.resend.com/emails', { method: 'POST' })
    const assertion = expect(p).rejects.toThrow('aborted')
    await vi.advanceTimersByTimeAsync(0)
    expect(timeoutSpy).toHaveBeenCalledWith(20_000)
    ac.abort()
    await assertion
    timeoutSpy.mockRestore()
  })
  it('a deadline tighter than the default attempt timeout shortens the abort', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => resendResponse(200)))
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
    const p = fetchResendWithRetry('https://api.resend.com/emails', { method: 'POST' }, { notAfter: Date.now() + 5_000 })
    await vi.advanceTimersByTimeAsync(0)
    await p
    const ms = timeoutSpy.mock.calls[0][0]
    expect(ms).toBeLessThanOrEqual(5_000)
    expect(ms).toBeGreaterThan(0)
    timeoutSpy.mockRestore()
  })
})

// A send that holds an action open: its last attempt must not outlive the deadline, and every attempt must be the same request
// (the provider refuses a reused Idempotency-Key with a different body).
describe('fetchResendWithRetry with its own attempt timeout and a deadline', () => {
  it('cuts each attempt to the time left and posts the same body again', async () => {
    const timeouts = vi.spyOn(AbortSignal, 'timeout')
    const fetchMock = vi.fn().mockResolvedValueOnce(resendResponse(429, '2')).mockResolvedValueOnce(resendResponse(200))
    vi.stubGlobal('fetch', fetchMock)
    const p = fetchResendWithRetry('https://api.resend.com/emails', { method: 'POST', body: '{"a":1}' },
      { notAfter: Date.now() + 5_000, attemptTimeoutMs: 30_000 })
    await vi.advanceTimersByTimeAsync(2_000)
    expect((await p).status).toBe(200)
    expect(timeouts.mock.calls.map(([ms]) => ms)).toEqual([5_000, 3_000])
    expect(fetchMock.mock.calls.map(([, init]) => (init as RequestInit).body)).toEqual(['{"a":1}', '{"a":1}'])
    timeouts.mockRestore()
  })
})
