// lib/turnstile.test.ts
//
// verifyTurnstile contract: fail CLOSED in production (VERCEL_ENV=production)
// when TURNSTILE_SECRET_KEY is unset; skip in dev / preview / CI; fail OPEN on
// Cloudflare network errors.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { verifyTurnstile } from './turnstile'

const fetchMock = vi.fn()

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock)
  vi.stubEnv('TURNSTILE_SECRET_KEY', '')
  vi.stubEnv('VERCEL_ENV', '')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  fetchMock.mockReset()
})

describe('verifyTurnstile — no secret configured', () => {
  it('rejects and logs a loud error in production', async () => {
    vi.stubEnv('VERCEL_ENV', 'production')
    const res = await verifyTurnstile('some-token')
    expect(res).toEqual({ ok: false, skipped: false })
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('TURNSTILE_SECRET_KEY'))
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('still rejects in production even with no token', async () => {
    vi.stubEnv('VERCEL_ENV', 'production')
    expect(await verifyTurnstile(null)).toEqual({ ok: false, skipped: false })
  })

  it('skips on a Vercel preview deployment (NODE_ENV is production there too)', async () => {
    vi.stubEnv('VERCEL_ENV', 'preview')
    vi.stubEnv('NODE_ENV', 'production')
    expect(await verifyTurnstile(null)).toEqual({ ok: true, skipped: true })
    expect(console.error).not.toHaveBeenCalled()
  })

  it('skips in dev / CI (VERCEL_ENV unset), even under a production-mode build', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    expect(await verifyTurnstile(null)).toEqual({ ok: true, skipped: true })
    expect(console.error).not.toHaveBeenCalled()
  })

  it('skips on Vercel development', async () => {
    vi.stubEnv('VERCEL_ENV', 'development')
    expect(await verifyTurnstile(undefined)).toEqual({ ok: true, skipped: true })
  })
})

describe('verifyTurnstile — secret configured', () => {
  beforeEach(() => {
    vi.stubEnv('TURNSTILE_SECRET_KEY', 'test-secret')
  })

  it('fails when the token is missing or empty', async () => {
    expect(await verifyTurnstile(null)).toEqual({ ok: false, skipped: false })
    expect(await verifyTurnstile('')).toEqual({ ok: false, skipped: false })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('returns ok on a successful siteverify and forwards secret, token and ip', async () => {
    fetchMock.mockResolvedValue({ json: async () => ({ success: true }) })
    expect(await verifyTurnstile('tok', '203.0.113.9')).toEqual({ ok: true, skipped: false })
    const [, init] = fetchMock.mock.calls[0]
    const body = new URLSearchParams(init.body as string)
    expect(body.get('secret')).toBe('test-secret')
    expect(body.get('response')).toBe('tok')
    expect(body.get('remoteip')).toBe('203.0.113.9')
  })

  it('returns not ok when Cloudflare rejects the token', async () => {
    fetchMock.mockResolvedValue({ json: async () => ({ success: false }) })
    expect(await verifyTurnstile('bad')).toEqual({ ok: false, skipped: false })
  })

  it('fails OPEN on a network error (outage must not lock out applicants)', async () => {
    fetchMock.mockRejectedValue(new Error('network down'))
    expect(await verifyTurnstile('tok')).toEqual({ ok: true, skipped: false })
    expect(console.warn).toHaveBeenCalled()
  })

  it('fails OPEN on an unparseable response', async () => {
    fetchMock.mockResolvedValue({
      json: async () => {
        throw new SyntaxError('bad json')
      },
    })
    expect(await verifyTurnstile('tok')).toEqual({ ok: true, skipped: false })
  })

  it('does not require VERCEL_ENV to verify in production when the secret is set', async () => {
    vi.stubEnv('VERCEL_ENV', 'production')
    fetchMock.mockResolvedValue({ json: async () => ({ success: true }) })
    expect(await verifyTurnstile('tok')).toEqual({ ok: true, skipped: false })
    expect(console.error).not.toHaveBeenCalled()
  })
})
