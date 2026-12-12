import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { computeRoute } from './routes'

const ORIGIN = { lat: 14.5568, lng: 121.0235 }
const DEST = { lat: 14.6091, lng: 121.0223 }

describe('computeRoute', () => {
  beforeEach(() => { vi.stubEnv('GOOGLE_ROUTES_API_KEY', 'test-key') })
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

  it('parses distanceMeters + duration into km and whole minutes', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ routes: [{ distanceMeters: 12345, duration: '1234s' }] }),
    }))
    const r = await computeRoute(ORIGIN, DEST)
    expect(r).toEqual({ status: 'ok', roadKm: 12.3, freeflowMinutes: 21 })
  })

  it('reports an empty routes array as no_route (not error)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }))
    expect(await computeRoute(ORIGIN, DEST)).toEqual({ status: 'no_route' })
  })

  it('reports an HTTP failure as error with the status code — NOT no_route', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false, status: 429, statusText: 'Too Many Requests', json: async () => ({}),
    }))
    const r = await computeRoute(ORIGIN, DEST)
    expect(r.status).toBe('error')
    expect((r as { reason: string }).reason).toContain('429')
  })

  it('reports a thrown fetch as error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')))
    expect((await computeRoute(ORIGIN, DEST)).status).toBe('error')
  })

  it('reports a missing API key as error without calling fetch', async () => {
    vi.unstubAllEnvs()
    vi.stubEnv('GOOGLE_ROUTES_API_KEY', '')
    vi.stubEnv('GOOGLE_GEOCODING_API_KEY', '')
    const spy = vi.fn()
    vi.stubGlobal('fetch', spy)
    expect((await computeRoute(ORIGIN, DEST)).status).toBe('error')
    expect(spy).not.toHaveBeenCalled()
  })
})
