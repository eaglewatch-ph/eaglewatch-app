import { describe, it, expect, vi, afterEach } from 'vitest'
import { geocodeQuery, resolveMapsShortLink } from './geocode'

afterEach(() => { vi.restoreAllMocks(); delete process.env.GOOGLE_GEOCODING_API_KEY })

function mockFetchJson(payload: unknown) {
  return vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify(payload), { status: 200 }) as Response,
  )
}

describe('geocodeQuery', () => {
  it('returns failed (no call) when the API key is missing', async () => {
    const spy = vi.spyOn(globalThis, 'fetch')
    const r = await geocodeQuery('anything, Philippines')
    expect(r.precision).toBe('failed')
    expect(spy).not.toHaveBeenCalled()
  })

  it('maps an OK rooftop result to coords + precision', async () => {
    process.env.GOOGLE_GEOCODING_API_KEY = 'k'
    mockFetchJson({
      status: 'OK',
      results: [{ geometry: { location: { lat: 14.55, lng: 121.02 }, location_type: 'ROOFTOP' } }],
    })
    const r = await geocodeQuery('Trinoma, Quezon City, Philippines')
    expect(r).toEqual({ precision: 'rooftop', lat: 14.55, lng: 121.02 })
  })

  it('returns failed on ZERO_RESULTS', async () => {
    process.env.GOOGLE_GEOCODING_API_KEY = 'k'
    mockFetchJson({ status: 'ZERO_RESULTS', results: [] })
    const r = await geocodeQuery('nowhere, Philippines')
    expect(r.precision).toBe('failed')
  })

  it('returns failed when fetch throws (never throws itself)', async () => {
    process.env.GOOGLE_GEOCODING_API_KEY = 'k'
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network'))
    const r = await geocodeQuery('x, Philippines')
    expect(r.precision).toBe('failed')
  })
})

describe('resolveMapsShortLink', () => {
  const redirect = (location: string, status = 302) => new Response(null, { status, headers: { location } })

  it('follows the redirect by hand and parses coords from the target without fetching it', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(redirect('https://www.google.com/maps/place/X/@14.6,120.99,17z'))
    const r = await resolveMapsShortLink('https://maps.app.goo.gl/abc')
    expect(r).toEqual({ kind: 'coords', lat: 14.6, lng: 120.99 })
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0][1]).toMatchObject({ redirect: 'manual' })
    expect(spy.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal) // bounded time
  })

  it('follows a multi-hop chain through Google hosts (country domain included)', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(redirect('https://goo.gl/maps/next'))
      .mockResolvedValueOnce(redirect('https://www.google.com.ph/maps/place/X/@10.7,122.56,17z'))
    expect(await resolveMapsShortLink('https://maps.app.goo.gl/abc')).toEqual({ kind: 'coords', lat: 10.7, lng: 122.56 })
  })

  it('returns none when the resolved URL has no coordinates', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(redirect('https://www.google.com/maps/place/Some+Mall'))
      .mockResolvedValueOnce(new Response('', { status: 200 }))
    expect(await resolveMapsShortLink('https://maps.app.goo.gl/abc')).toEqual({ kind: 'none' })
  })

  it.each([
    ['an internal address', 'http://169.254.169.254/latest/meta-data/'],
    ['a non-Google host', 'https://evil.example/x'],
    ['a look-alike host', 'https://www.google.com.evil.example/maps'],
    ['an http downgrade', 'http://www.google.com/maps/place/X'],
  ])('never follows a redirect to %s', async (_l, location) => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(redirect(location))
    expect(await resolveMapsShortLink('https://maps.app.goo.gl/abc')).toEqual({ kind: 'none' })
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('gives up after the hop cap instead of looping', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => redirect('https://goo.gl/maps/loop'))
    expect(await resolveMapsShortLink('https://maps.app.goo.gl/abc')).toEqual({ kind: 'none' })
    expect(spy.mock.calls.length).toBeLessThanOrEqual(6)
  })
})
