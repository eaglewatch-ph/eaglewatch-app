import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetStagingMaintenanceCache, stagingMaintenanceOn } from '../maintenance'
import type { StagingEnv } from '../flag'

const ENV = {
  APP_ENV: 'staging', VERCEL_TARGET_ENV: 'staging',
  NEXT_PUBLIC_SUPABASE_URL: 'https://staging-ref-example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service-key',
} as StagingEnv
const json = (body: string, status = 200) => new Response(body, { status, headers: { 'content-type': 'application/json' } })

let fetchMock: ReturnType<typeof vi.fn>
beforeEach(() => {
  resetStagingMaintenanceCache()
  fetchMock = vi.fn(async () => json('false'))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

describe('stagingMaintenanceOn (the staging-DB flag, fail closed)', () => {
  it('asks staging_maintenance_on with the service key and an empty body; only a 200 `false` is "not in maintenance"', async () => {
    expect(await stagingMaintenanceOn(ENV)).toBe(false)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://staging-ref-example.supabase.co/rest/v1/rpc/staging_maintenance_on')
    expect(init.method).toBe('POST')
    expect(init.body).toBe('{}')
    expect(init.headers).toMatchObject({ apikey: 'synthetic-service-key', Authorization: 'Bearer synthetic-service-key' })
  })

  it.each([
    ['true', json('true')],
    ['a non-200 status', json('false', 500)],
    ['a 401', json('{"message":"nope"}', 401)],
    ['bad JSON', json('<html>')],
    ['a non-boolean body', json('"false"')],
    ['a wrapped body', json('[false]')],
  ])('is ON for %s', async (_name, res) => {
    // Catches: a broken or missing flag RPC leaving a half-restored database open to sign-ins.
    fetchMock.mockResolvedValue(res)
    expect(await stagingMaintenanceOn(ENV)).toBe(true)
  })

  it('is ON on a network error and with no service key (no request is made)', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'))
    expect(await stagingMaintenanceOn(ENV)).toBe(true)
    resetStagingMaintenanceCache()
    fetchMock.mockClear()
    expect(await stagingMaintenanceOn({ ...ENV, SUPABASE_SERVICE_ROLE_KEY: undefined })).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('is ON when the answer takes longer than ~2s', async () => {
    vi.useFakeTimers()
    fetchMock.mockImplementation((_u: string, init: RequestInit) => new Promise((_res, rej) => {
      init.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')))
    }))
    const p = stagingMaintenanceOn(ENV)
    await vi.advanceTimersByTimeAsync(2100)
    expect(await p).toBe(true)
  })

  it('caches only the ON answer (10 s per isolate); the open answer is read on every request', async () => {
    // Catches: a cached "open" answer letting requests through for up to 10 s after the refresh script sets the flag.
    vi.useFakeTimers()
    await stagingMaintenanceOn(ENV)
    await stagingMaintenanceOn(ENV)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    fetchMock.mockImplementation(async () => json('true'))
    expect(await stagingMaintenanceOn(ENV)).toBe(true)
    expect(await stagingMaintenanceOn(ENV)).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(10_001)
    await stagingMaintenanceOn(ENV)
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('off staging it is false with zero requests', async () => {
    expect(await stagingMaintenanceOn({})).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
