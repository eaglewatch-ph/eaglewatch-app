import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockRpc = vi.fn()
const mockCaptureException = vi.fn()

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ rpc: mockRpc }),
}))
vi.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}))

import { checkRateLimit } from '@/lib/rate-limit/check'

describe('checkRateLimit', () => {
  beforeEach(() => {
    mockRpc.mockReset()
    mockCaptureException.mockReset()
  })

  it('returns allowed + remaining when RPC says allowed', async () => {
    mockRpc.mockResolvedValue({
      data: [{ allowed: true, current_count: 3, retry_after_seconds: 0 }],
      error: null,
    })
    const r = await checkRateLimit({ key: 'x', limit: 10, windowSeconds: 60 })
    expect(r).toEqual({ allowed: true, remaining: 7 })
    expect(mockRpc).toHaveBeenCalledWith('consume_rate_limit', {
      p_bucket_key: 'x',
      p_window_seconds: 60,
      p_limit: 10,
    })
  })

  it('returns denied + retryAfter when RPC says denied', async () => {
    mockRpc.mockResolvedValue({
      data: [{ allowed: false, current_count: 11, retry_after_seconds: 47 }],
      error: null,
    })
    const r = await checkRateLimit({ key: 'x', limit: 10, windowSeconds: 60 })
    expect(r).toEqual({ allowed: false, retryAfter: 47, limit: 10 })
  })

  it('clamps remaining to 0 when current_count exceeds limit', async () => {
    mockRpc.mockResolvedValue({
      data: [{ allowed: true, current_count: 15, retry_after_seconds: 0 }],
      error: null,
    })
    const r = await checkRateLimit({ key: 'x', limit: 10, windowSeconds: 60 })
    expect(r).toEqual({ allowed: true, remaining: 0 })
  })

  it('fails open + captures to Sentry when RPC returns an error', async () => {
    mockRpc.mockResolvedValue({
      data: null,
      error: { message: 'db down' },
    })
    const r = await checkRateLimit({ key: 'x', limit: 10, windowSeconds: 60 })
    expect(r).toEqual({ allowed: true, remaining: 10 })
    expect(mockCaptureException).toHaveBeenCalledOnce()
  })

  it('fails open + captures to Sentry when RPC throws', async () => {
    mockRpc.mockRejectedValue(new Error('connection refused'))
    const r = await checkRateLimit({ key: 'x', limit: 10, windowSeconds: 60 })
    expect(r).toEqual({ allowed: true, remaining: 10 })
    expect(mockCaptureException).toHaveBeenCalledOnce()
  })

  it('fails open when RPC returns empty data array', async () => {
    mockRpc.mockResolvedValue({ data: [], error: null })
    const r = await checkRateLimit({ key: 'x', limit: 10, windowSeconds: 60 })
    expect(r).toEqual({ allowed: true, remaining: 10 })
    expect(mockCaptureException).toHaveBeenCalledOnce()
  })

  it('hands an optional signal to the RPC builder via .abortSignal', async () => {
    const result = {
      data: [{ allowed: true, current_count: 1, retry_after_seconds: 0 }],
      error: null,
    }
    const abortSignal = vi.fn().mockResolvedValue(result)
    mockRpc.mockReturnValue({ abortSignal })
    const signal = new AbortController().signal
    const r = await checkRateLimit({ key: 'x', limit: 10, windowSeconds: 60, signal })
    expect(abortSignal).toHaveBeenCalledWith(signal)
    expect(r).toEqual({ allowed: true, remaining: 9 })
  })

  it('fails open when the signal aborts the RPC', async () => {
    const abortSignal = vi.fn().mockRejectedValue(new DOMException('aborted', 'AbortError'))
    mockRpc.mockReturnValue({ abortSignal })
    const r = await checkRateLimit({
      key: 'x',
      limit: 10,
      windowSeconds: 60,
      signal: AbortSignal.abort(),
    })
    expect(r).toEqual({ allowed: true, remaining: 10 })
  })
})
