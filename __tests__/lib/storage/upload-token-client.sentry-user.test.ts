// #2206: upload-recovery events must carry the account even when supabase's auth listener never fired (hung auth lock).
// server_ok reports the SERVER-VERIFIED id and seeds the Sentry scope; failures report the id the caller expected.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { reportUploadRecovery, setSentryUserIdIfUnknown, getSentryAuthGeneration } = vi.hoisted(() => ({
  reportUploadRecovery: vi.fn(), setSentryUserIdIfUnknown: vi.fn(), getSentryAuthGeneration: vi.fn(() => 7),
}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn(), getSentryAuthGeneration, setSentryUserIdIfUnknown }))
vi.mock('@/lib/monitoring/report-upload-recovery', () => ({ reportUploadRecovery }))

import { fetchServerToken, resetUploadTokenState } from '@/lib/storage/upload-token-client'

const fetchMock = vi.fn()
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

beforeEach(() => {
  vi.useFakeTimers()
  resetUploadTokenState()
  reportUploadRecovery.mockReset()
  setSentryUserIdIfUnknown.mockReset()
  getSentryAuthGeneration.mockReset()
  getSentryAuthGeneration.mockReturnValue(7)
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('fetchServerToken -> Sentry user', () => {
  it('seeds with the auth generation captured when the request STARTED, not when the reply settles (R1-B2)', async () => {
    let release!: (r: Response) => void
    fetchMock.mockImplementation(() => new Promise<Response>((res) => { release = res }))
    const p = fetchServerToken(undefined, 'u-verified')
    getSentryAuthGeneration.mockReturnValue(8) // a sign-in/out lands while the request is in flight
    release(reply({ ok: true, token: 'tok', userId: 'u-verified' }))
    await p
    expect(setSentryUserIdIfUnknown).toHaveBeenCalledWith('u-verified', 7)
  })

  it('server_ok reports the verified userId, seeds the scope, and still resolves { token } only', async () => {
    fetchMock.mockResolvedValue(reply({ ok: true, token: 'tok', userId: 'u-verified' }))
    const r = await fetchServerToken(undefined, 'u-verified')
    expect(r).toEqual({ token: 'tok' })
    expect(reportUploadRecovery).toHaveBeenCalledWith('server_ok', 'u-verified')
    expect(setSentryUserIdIfUnknown).toHaveBeenCalledWith('u-verified', 7)
  })

  it('server_ok without an expected id still uses the verified id from the reply', async () => {
    fetchMock.mockResolvedValue(reply({ ok: true, token: 'tok', userId: 'u-from-server' }))
    expect(await fetchServerToken()).toEqual({ token: 'tok' })
    expect(reportUploadRecovery).toHaveBeenCalledWith('server_ok', 'u-from-server')
    expect(setSentryUserIdIfUnknown).toHaveBeenCalledWith('u-from-server', 7)
  })

  it('server_ok with no usable id anywhere reports without a user and does not touch the scope', async () => {
    fetchMock.mockResolvedValue(reply({ ok: true, token: 'tok' }))
    await fetchServerToken()
    expect(reportUploadRecovery).toHaveBeenCalledWith('server_ok', undefined)
    expect(setSentryUserIdIfUnknown).not.toHaveBeenCalled()
  })

  it('a refusal (server_failed) reports the expected id and never seeds the scope', async () => {
    fetchMock.mockResolvedValue(reply({ ok: false }, 401))
    expect(await fetchServerToken(undefined, 'u-expected')).toBe('failed')
    expect(reportUploadRecovery).toHaveBeenCalledWith('server_failed', 'u-expected')
    expect(setSentryUserIdIfUnknown).not.toHaveBeenCalled()
  })

  it('a user mismatch reports the EXPECTED id (the other account is never attached) and never seeds the scope', async () => {
    fetchMock.mockResolvedValue(reply({ ok: true, token: 'tok', userId: 'someone-else' }))
    expect(await fetchServerToken(undefined, 'u-expected')).toBe('user-mismatch')
    expect(reportUploadRecovery).toHaveBeenCalledWith('user_mismatch', 'u-expected')
    expect(setSentryUserIdIfUnknown).not.toHaveBeenCalled()
  })

  it('no response (unreachable) reports the expected id', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    expect(await fetchServerToken(undefined, 'u-expected')).toBe('failed')
    expect(reportUploadRecovery).toHaveBeenCalledWith('server_unreachable', 'u-expected')
  })

  it('a timeout reports the expected id', async () => {
    fetchMock.mockImplementation((_u: string, init: RequestInit) => new Promise((_res, rej) => {
      init.signal!.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')))
    }))
    const p = fetchServerToken(undefined, 'u-expected')
    await vi.advanceTimersByTimeAsync(15_000)
    expect(await p).toBe('timeout')
    expect(reportUploadRecovery).toHaveBeenCalledWith('server_timeout', 'u-expected')
  })
})
