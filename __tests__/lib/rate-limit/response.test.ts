import { describe, it, expect } from 'vitest'
import { NextRequest } from 'next/server'
import { tooManyRequests } from '@/lib/rate-limit/response'

function makeReq(accept: string, pathname = '/foo'): NextRequest {
  return new NextRequest(`http://localhost${pathname}`, {
    headers: { accept },
  })
}

describe('tooManyRequests', () => {
  it('returns JSON 429 for non-HTML callers', async () => {
    const res = tooManyRequests(
      makeReq('application/json'),
      { retryAfter: 47, limit: 100 },
      'soundoff_submit',
    )
    expect(res.status).toBe(429)
    expect(res.headers.get('Content-Type')).toMatch(/application\/json/)
    expect(res.headers.get('Retry-After')).toBe('47')
    expect(res.headers.get('X-RateLimit-Limit')).toBe('100')
    const body = await res.json()
    expect(body).toEqual({ error: 'rate_limit_exceeded', retryAfter: 47 })
  })

  it('rewrites to /429 page for HTML callers', () => {
    const res = tooManyRequests(
      makeReq('text/html', '/auth/callback'),
      { retryAfter: 30 },
      'auth_callback',
    )
    expect(res.status).toBe(429)
    expect(res.headers.get('Retry-After')).toBe('30')
    const location = res.headers.get('x-middleware-rewrite')
    expect(location).toBeTruthy()
    const url = new URL(location!)
    expect(url.pathname).toBe('/429')
    expect(url.searchParams.get('retryAfter')).toBe('30')
    expect(url.searchParams.get('returnTo')).toBe('/auth/callback')
    expect(url.searchParams.get('limit')).toBe('auth_callback')
  })

  it('omits X-RateLimit-Limit when limit is undefined', () => {
    const res = tooManyRequests(
      makeReq('application/json'),
      { retryAfter: 5 },
      'unsubscribe',
    )
    expect(res.headers.get('X-RateLimit-Limit')).toBe('')
  })
})
