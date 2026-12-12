import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockCheck = vi.fn()
const mockLog = vi.fn().mockResolvedValue(undefined)
const mockRequireUser = vi.fn()

vi.mock('@/lib/rate-limit/check', () => ({
  checkRateLimit: (...a: unknown[]) => mockCheck(...a),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: (...a: unknown[]) => mockLog(...a),
}))
vi.mock('@/lib/auth', () => ({
  requireUser: () => mockRequireUser(),
}))

import {
  gate,
  withRateLimit,
  rateLimitError,
  rateLimitKey,
  RateLimitError,
} from '@/lib/rate-limit/wrap'

beforeEach(() => {
  mockCheck.mockReset()
  mockLog.mockClear()
  mockRequireUser.mockReset()
})

describe('rateLimitKey', () => {
  it('joins name and scopeId with a colon', () => {
    expect(rateLimitKey('soundoff_submit', 'user:abc')).toBe('soundoff_submit:user:abc')
  })
})

describe('rateLimitError', () => {
  it('formats friendly minutes for retryAfter >= 60', () => {
    const r = rateLimitError(
      { allowed: false, retryAfter: 1800, limit: 75 },
      'soundoff_submit',
    )
    expect(r.error).toBe('rate_limit_exceeded')
    expect(r.message).toMatch(/sound-off/i)
    expect(r.retryAfter).toBe(1800)
  })

  it('formats seconds for retryAfter < 60', () => {
    const r = rateLimitError(
      { allowed: false, retryAfter: 45, limit: 450 },
      'default_server_action',
    )
    expect(r.message).toMatch(/45 seconds/)
  })

  it('uses USER_MESSAGES override when present', () => {
    const r = rateLimitError(
      { allowed: false, retryAfter: 100, limit: 150 },
      'photo_upload',
    )
    expect(r.message).toMatch(/photo/i)
  })
})

describe('gate', () => {
  it('returns allowed result without writing audit log', async () => {
    mockCheck.mockResolvedValue({ allowed: true, remaining: 5 })
    const r = await gate('soundoff_submit', 'user:abc', { userId: 'abc' })
    expect(r).toEqual({ allowed: true, remaining: 5 })
    expect(mockLog).not.toHaveBeenCalled()
  })

  it('writes audit log with metadata on deny', async () => {
    mockCheck.mockResolvedValue({ allowed: false, retryAfter: 30, limit: 75 })
    const r = await gate('soundoff_submit', 'user:abc', { userId: 'abc' })
    expect(r.allowed).toBe(false)
    expect(mockLog).toHaveBeenCalledOnce()
    const call = mockLog.mock.calls[0][0]
    expect(call.action).toBe('rate_limit.exceeded')
    expect(call.actor).toEqual({ id: 'abc' })
    expect(call.metadata).toMatchObject({
      limit_name: 'soundoff_submit',
      retry_after: 30,
      bucket_scope: 'user:abc',
    })
  })

  it('does not throw if logAuditEvent rejects', async () => {
    mockCheck.mockResolvedValue({ allowed: false, retryAfter: 1, limit: 1 })
    mockLog.mockRejectedValueOnce(new Error('audit failure'))
    await expect(
      gate('soundoff_submit', 'user:abc'),
    ).resolves.toBeDefined()
  })
})

describe('withRateLimit', () => {
  it('resolves user, gates, and calls handler when allowed', async () => {
    mockRequireUser.mockResolvedValue({ id: 'user-1' })
    mockCheck.mockResolvedValue({ allowed: true, remaining: 5 })
    const handler = vi.fn().mockResolvedValue({ ok: true })
    const wrapped = withRateLimit('soundoff_submit', handler)
    const result = await wrapped('arg-a', 'arg-b')
    expect(handler).toHaveBeenCalledWith({ id: 'user-1' }, 'arg-a', 'arg-b')
    expect(result).toEqual({ ok: true })
  })

  it('returns rate-limit error without calling handler when denied', async () => {
    mockRequireUser.mockResolvedValue({ id: 'user-1' })
    mockCheck.mockResolvedValue({ allowed: false, retryAfter: 30, limit: 75 })
    const handler = vi.fn()
    const wrapped = withRateLimit('soundoff_submit', handler)
    const result = await wrapped('x')
    expect(handler).not.toHaveBeenCalled()
    expect(result).toMatchObject({ error: 'rate_limit_exceeded', retryAfter: 30 })
  })

  it('uses default_server_action when name is null', async () => {
    mockRequireUser.mockResolvedValue({ id: 'user-1' })
    mockCheck.mockResolvedValue({ allowed: true, remaining: 5 })
    const handler = vi.fn().mockResolvedValue({ ok: true })
    const wrapped = withRateLimit(null, handler)
    await wrapped()
    expect(mockCheck).toHaveBeenCalledWith({
      key: 'default_server_action:user:user-1',
      limit: 450,
      windowSeconds: 60,
    })
  })
})

describe('RateLimitError', () => {
  it('carries limit + retryAfter + limitName', () => {
    const err = new RateLimitError(150, 60, 'photo_upload')
    expect(err.limit).toBe(150)
    expect(err.retryAfter).toBe(60)
    expect(err.limitName).toBe('photo_upload')
    expect(err.name).toBe('RateLimitError')
    expect(err.message).toBe('rate_limit_exceeded')
  })
})
