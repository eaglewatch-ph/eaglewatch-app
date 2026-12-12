import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest, NextResponse } from 'next/server'

const mockGate = vi.fn()
const mockGetClientIp = vi.fn()
const mockUpdateSession = vi.fn()

vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: (...a: unknown[]) => mockGate(...a),
}))
vi.mock('@/lib/rate-limit/ip', () => ({
  getClientIp: (...a: unknown[]) => mockGetClientIp(...a),
}))
vi.mock('@/lib/supabase/middleware', () => ({
  updateSession: (...a: unknown[]) => mockUpdateSession(...a),
}))

// Force the production path in middleware (NODE_ENV !== 'test') so the
// Layer 2 gates actually fire. Vitest defaults NODE_ENV to 'test'.
const originalNodeEnv = process.env.NODE_ENV
beforeEach(() => {
  ;(process.env as Record<string, string>).NODE_ENV = 'production'
  mockGate.mockReset()
  mockGetClientIp.mockReset().mockReturnValue('203.0.113.5')
  mockUpdateSession.mockResolvedValue({
    supabaseResponse: NextResponse.next(),
    user: null,
    supabase: {
      from: () => ({
        select: () => ({
          eq: () => ({
            single: async () => ({ data: null }),
          }),
        }),
      }),
    },
  })
})

afterEach(() => {
  ;(process.env as Record<string, string>).NODE_ENV = originalNodeEnv ?? 'test'
})

import { middleware } from '@/middleware'
import { afterEach } from 'vitest'

function makeReq(pathname: string, method = 'GET'): NextRequest {
  return new NextRequest(`http://localhost${pathname}`, {
    method,
    headers: { accept: 'text/html' },
  })
}

describe('middleware Layer 2 rate limiting', () => {
  it('rejects /auth/callback when over limit', async () => {
    mockGate.mockResolvedValue({ allowed: false, retryAfter: 30, limit: 60 })
    const res = await middleware(makeReq('/auth/callback'))
    expect(res.status).toBe(429)
    expect(mockGate).toHaveBeenCalledWith('auth_callback', 'ip:203.0.113.5')
  })

  it('rejects /notifications/unsubscribe when over limit', async () => {
    mockGate.mockResolvedValue({ allowed: false, retryAfter: 5, limit: 300 })
    const res = await middleware(makeReq('/notifications/unsubscribe?token=abc'))
    expect(res.status).toBe(429)
    expect(mockGate).toHaveBeenCalledWith('unsubscribe', 'ip:203.0.113.5')
  })

  it('passes through /auth/callback when under limit', async () => {
    mockGate.mockResolvedValue({ allowed: true, remaining: 50 })
    const res = await middleware(makeReq('/auth/callback'))
    expect(res.status).not.toBe(429)
  })

  it('does not gate /dashboard paths', async () => {
    mockGate.mockResolvedValue({ allowed: true, remaining: 50 })
    await middleware(makeReq('/dashboard'))
    expect(mockGate).not.toHaveBeenCalled()
  })

  it('skips gating when client IP is null', async () => {
    mockGetClientIp.mockReturnValue(null)
    await middleware(makeReq('/auth/callback'))
    expect(mockGate).not.toHaveBeenCalled()
  })

  it('skips entirely in NODE_ENV=test', async () => {
    ;(process.env as Record<string, string>).NODE_ENV = 'test'
    await middleware(makeReq('/auth/callback'))
    expect(mockGate).not.toHaveBeenCalled()
    expect(mockGetClientIp).not.toHaveBeenCalled()
  })
})
