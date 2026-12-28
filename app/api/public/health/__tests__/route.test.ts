// app/api/public/health/__tests__/route.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'

const dbResult = vi.fn()
const abortSignalSpy = vi.fn()
const fromSpy = vi.fn()
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      fromSpy(table)
      const builder = {
        select: () => builder,
        limit: () => builder,
        abortSignal: (s: AbortSignal) => {
          abortSignalSpy(s)
          return builder
        },
        then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
          Promise.resolve(dbResult()).then(res, rej),
      }
      return builder
    },
  }),
}))

const checkRateLimit = vi.fn()
vi.mock('@/lib/rate-limit/check', () => ({
  checkRateLimit: (...a: unknown[]) => checkRateLimit(...a),
}))

import { GET } from '../route'

const fetchMock = vi.fn()

function req(headers: Record<string, string> = {}): NextRequest {
  return new NextRequest('http://localhost/api/public/health', { headers })
}

describe('GET /api/public/health', () => {
  beforeEach(() => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example-project.supabase.test'
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-key-synthetic'
    dbResult.mockReset().mockResolvedValue({ error: null, status: 200 })
    abortSignalSpy.mockReset()
    fromSpy.mockReset()
    checkRateLimit.mockReset().mockResolvedValue({ allowed: true, remaining: 29 })
    fetchMock.mockReset().mockResolvedValue(new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('returns 200 with both checks ok and is never cached', async () => {
    const res = await GET(req())
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toEqual({ ok: true, checks: { db: 'ok', auth: 'ok' } })
  })

  it('reads one cheap row through the admin client with a timeout signal', async () => {
    await GET(req())
    expect(fromSpy).toHaveBeenCalledWith('payroll_batches')
    expect(abortSignalSpy).toHaveBeenCalledTimes(1)
    expect(abortSignalSpy.mock.calls[0][0]).toBeInstanceOf(AbortSignal)
  })

  it('calls GoTrue /auth/v1/health with the anon key and a timeout signal', async () => {
    await GET(req())
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://example-project.supabase.test/auth/v1/health')
    expect(init.headers).toMatchObject({ apikey: 'anon-key-synthetic' })
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(init.cache).toBe('no-store')
  })

  it('503s with db fail when the database read returns an error', async () => {
    dbResult.mockResolvedValue({ error: { message: 'secret-db-host.internal down', code: '57P01' }, status: 503 })
    const res = await GET(req())
    expect(res.status).toBe(503)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toEqual({ ok: false, checks: { db: 'fail', auth: 'ok' } })
  })

  it('503s with db fail when the database read rejects', async () => {
    dbResult.mockRejectedValue(new Error('boom'))
    const res = await GET(req())
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ ok: false, checks: { db: 'fail', auth: 'ok' } })
  })

  it('503s with auth fail when GoTrue answers non-200', async () => {
    fetchMock.mockResolvedValue(new Response('down', { status: 502 }))
    const res = await GET(req())
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ ok: false, checks: { db: 'ok', auth: 'fail' } })
  })

  it('503s with auth fail when the auth fetch throws or times out', async () => {
    fetchMock.mockRejectedValue(new DOMException('The operation timed out.', 'TimeoutError'))
    const res = await GET(req())
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ ok: false, checks: { db: 'ok', auth: 'fail' } })
  })

  it('reports both failing at once', async () => {
    dbResult.mockResolvedValue({ error: { message: 'x' }, status: 0 })
    fetchMock.mockRejectedValue(new Error('network'))
    const res = await GET(req())
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ ok: false, checks: { db: 'fail', auth: 'fail' } })
  })

  it('fails auth when the public env vars are missing', async () => {
    delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
    const res = await GET(req())
    expect(res.status).toBe(503)
    expect(fetchMock).not.toHaveBeenCalled()
    expect((await res.json()).checks.auth).toBe('fail')
  })

  it('starts the auth call without waiting for a slow database read', async () => {
    let releaseDb!: () => void
    dbResult.mockReturnValue(new Promise((r) => { releaseDb = () => r({ error: null, status: 200 }) }))
    const pending = GET(req())
    // Let the limiter await settle and the checks start.
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    releaseDb()
    const res = await pending
    expect(res.status).toBe(200)
  })

  it('never puts error text, hosts or keys in the body', async () => {
    dbResult.mockResolvedValue({ error: { message: 'secret-db-host.internal down' }, status: 500 })
    fetchMock.mockRejectedValue(new Error('anon-key-synthetic example-project.supabase.test'))
    const res = await GET(req())
    const text = await res.text()
    expect(text).not.toMatch(/secret-db-host|anon-key-synthetic|example-project|boom|Error/)
  })

  it('logs failures with a constant first argument', async () => {
    dbResult.mockResolvedValue({ error: { message: 'x', code: '57P01' }, status: 500 })
    await GET(req())
    expect(console.error).toHaveBeenCalledWith(
      '[health] check failed',
      expect.objectContaining({ check: 'db' }),
    )
  })

  it('429s when the per-IP limit is exceeded, without touching the backends', async () => {
    checkRateLimit.mockResolvedValue({ allowed: false, retryAfter: 17, limit: 30 })
    const res = await GET(req({ 'x-forwarded-for': '203.0.113.9' }))
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('17')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(fromSpy).not.toHaveBeenCalled()
  })

  it('keys the limiter per client IP', async () => {
    await GET(req({ 'x-forwarded-for': '198.51.100.1, 203.0.113.9' }))
    expect(checkRateLimit).toHaveBeenCalledWith({
      key: 'health_check:ip:203.0.113.9',
      limit: 30,
      windowSeconds: 60,
      signal: expect.any(AbortSignal),
    })
  })

  // The old address reads this status before moving a guard (NewAddressBanner): without the header the browser
  // hides every answer from it, and no phone ever moves.
  it.each<[number, () => void]>([
    [200, () => {}],
    [429, () => { checkRateLimit.mockResolvedValue({ allowed: false, retryAfter: 17, limit: 30 }) }],
    [503, () => { dbResult.mockResolvedValue({ error: { message: 'x' }, status: 500 }) }],
  ])('lets the old address read a %i answer', async (status, arrange) => {
    arrange()
    const res = await GET(req())
    expect(res.status).toBe(status)
    expect(res.headers.get('access-control-allow-origin')).toBe('https://eaglewatch.vercel.app')
  })

  it('fails open when the rate-limit store itself errors', async () => {
    checkRateLimit.mockRejectedValue(new Error('limiter down'))
    const res = await GET(req())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, checks: { db: 'ok', auth: 'ok' } })
  })

  it('fails open and still runs both checks when the limiter never settles', async () => {
    vi.useFakeTimers()
    try {
      checkRateLimit.mockReturnValue(new Promise(() => {}))
      const pending = GET(req())
      await vi.advanceTimersByTimeAsync(1600)
      const res = await pending
      expect(res.status).toBe(200)
      expect(fromSpy).toHaveBeenCalledWith('payroll_batches')
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(console.error).toHaveBeenCalledWith(
        '[health] rate limiter timed out, failing open',
        expect.objectContaining({ timeoutMs: 1500 }),
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it('passes a timeout signal to the limiter so the RPC itself is cancelled', async () => {
    await GET(req())
    expect(checkRateLimit.mock.calls[0][0].signal).toBeInstanceOf(AbortSignal)
  })
})
