import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fetchFilingCheck, fetchFilingKinds, cachedFilingKindOff, resetFilingKindsCache, FILING_KINDS_TTL_MS, FILING_KINDS_FETCH_TIMEOUT_MS } from '../filing-fetch'

const fetchMock = vi.fn()
const ok = (body: unknown, extra: Partial<Response> = {}) => ({ ok: true, status: 200, redirected: false, json: async () => body, ...extra }) as Response
const INPUT = { kind: 'ci', surface: 'ci-submit', filingToken: 't', context: {}, segments: [] } as never

beforeEach(() => { vi.useFakeTimers(); fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); resetFilingKindsCache() })
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('fetchFilingCheck', () => {
  it('POSTs JSON same-origin to the route with the abort signal', async () => {
    fetchMock.mockResolvedValue(ok({ status: 'ready', items: [] }))
    const ctl = new AbortController()
    expect(await fetchFilingCheck(INPUT, ctl.signal)).toEqual({ status: 'ready', items: [] })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/ai-grammar/filing')
    expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: ctl.signal })
    expect(init.headers).toEqual({ 'content-type': 'application/json' })
  })
  it('REJECTS on a network error, a non-2xx, a redirected response (signed out) and a bad shape', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('network'))
    await expect(fetchFilingCheck(INPUT)).rejects.toThrow()
    fetchMock.mockResolvedValueOnce(ok({}, { ok: false, status: 500 }))
    await expect(fetchFilingCheck(INPUT)).rejects.toThrow()
    fetchMock.mockResolvedValueOnce(ok({ status: 'ready', items: [] }, { redirected: true }))
    await expect(fetchFilingCheck(INPUT)).rejects.toThrow()
    fetchMock.mockResolvedValueOnce(ok({ nope: true }))
    await expect(fetchFilingCheck(INPUT)).rejects.toThrow()
  })
})

describe('fetchFilingKinds', () => {
  it('returns the set the route answered', async () => {
    fetchMock.mockResolvedValue(ok({ kinds: ['ci', 'dar'] }))
    expect([...(await fetchFilingKinds())].sort()).toEqual(['ci', 'dar'])
  })
  it('dedupes concurrent callers (StrictMode, ten supervisor sections) into ONE request', async () => {
    fetchMock.mockResolvedValue(ok({ kinds: ['ci'] }))
    await Promise.all([fetchFilingKinds(), fetchFilingKinds(), fetchFilingKinds()])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
  it('caches for the TTL, then asks again', async () => {
    fetchMock.mockResolvedValue(ok({ kinds: ['ci'] }))
    await fetchFilingKinds(); await fetchFilingKinds()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(FILING_KINDS_TTL_MS + 1)
    await fetchFilingKinds()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
  it('a switch change is honoured once the TTL expires', async () => {
    fetchMock.mockResolvedValueOnce(ok({ kinds: ['ci'] }))
    expect([...(await fetchFilingKinds())]).toEqual(['ci'])
    fetchMock.mockResolvedValueOnce(ok({ kinds: [] }))                 // the switch was turned Off meanwhile
    vi.advanceTimersByTime(FILING_KINDS_TTL_MS + 1)
    expect((await fetchFilingKinds()).size).toBe(0)
  })
  it('a STALLED shared request is aborted after FILING_KINDS_FETCH_TIMEOUT_MS, answers the empty set, and the next call starts a fresh request', async () => {
    fetchMock.mockImplementationOnce((_u: string, init: RequestInit) => new Promise((_r, rej) => init.signal!.addEventListener('abort', () => rej(new Error('aborted')))))
    const first = fetchFilingKinds()
    const second = fetchFilingKinds()                                   // shares the stalled request
    await vi.advanceTimersByTimeAsync(FILING_KINDS_FETCH_TIMEOUT_MS)
    expect((await first).size).toBe(0)
    expect((await second).size).toBe(0)
    fetchMock.mockResolvedValueOnce(ok({ kinds: ['ci'] }))
    expect([...(await fetchFilingKinds())]).toEqual(['ci'])             // not stuck behind the dead request
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
  it('a failed read is empty for THAT call only and is retried on the next one (not cached as "none" for the TTL)', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('network'))
    expect((await fetchFilingKinds()).size).toBe(0)
    fetchMock.mockResolvedValueOnce(ok({ kinds: ['dar'] }))
    expect([...(await fetchFilingKinds())]).toEqual(['dar'])
  })
  it('ANY failure is an empty set (no step) and is never cached', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('network'))
    expect((await fetchFilingKinds()).size).toBe(0)
    // A redirected reply with an otherwise VALID body: only the redirect check can make it fail (a signed-out fetch lands on /login).
    // MUTATION: drop `|| res.redirected` in postJson → this answers {ci} (and caches it).
    fetchMock.mockResolvedValueOnce(ok({ kinds: ['ci'] }, { redirected: true }))
    expect((await fetchFilingKinds()).size).toBe(0)
    fetchMock.mockResolvedValueOnce(ok({ kinds: 'ci' }))
    expect((await fetchFilingKinds()).size).toBe(0)
    fetchMock.mockResolvedValueOnce(ok({ kinds: ['ci'] }))
    expect([...(await fetchFilingKinds())]).toEqual(['ci'])   // the failures did not stick
  })
  it('ignores unknown kind strings from the server', async () => {
    fetchMock.mockResolvedValue(ok({ kinds: ['ci', 'bogus'] }))
    expect([...(await fetchFilingKinds())]).toEqual(['ci'])
  })
})

describe('cachedFilingKindOff (the asymmetric rule begin() applies first)', () => {
  // MUTATION: return kindsCache !== null (ignore the kind) → the On / other-kind expectations flip.
  it('true only for a cached answer WITHOUT the kind — never for no answer, a failed read, or a cached On', async () => {
    expect(cachedFilingKindOff('ci')).toBe(false)                         // no answer yet
    fetchMock.mockRejectedValueOnce(new TypeError('network'))
    await fetchFilingKinds()
    expect(cachedFilingKindOff('ci')).toBe(false)                         // a failure is not cached, so it is not Off
    fetchMock.mockResolvedValueOnce(ok({ kinds: ['ci'] }))
    await fetchFilingKinds()
    expect(cachedFilingKindOff('ci')).toBe(false)                         // On
    expect(cachedFilingKindOff('dar')).toBe(true)                         // Off
    expect(fetchMock).toHaveBeenCalledTimes(2)                            // a FRESH Off answer starts no request
  })
  // MUTATION: drop the background refresh → no third request and the cache stays Off.
  it('a STALE Off answer is still trusted, and refreshes the cache in the background', async () => {
    fetchMock.mockResolvedValueOnce(ok({ kinds: [] }))
    await fetchFilingKinds()
    vi.advanceTimersByTime(FILING_KINDS_TTL_MS + 1)
    fetchMock.mockResolvedValueOnce(ok({ kinds: ['ci'] }))
    expect(cachedFilingKindOff('ci')).toBe(true)                          // this attempt: Off, at once
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await vi.waitFor(() => expect(cachedFilingKindOff('ci')).toBe(false))  // the refresh landed: On for the next attempt
  })
})
