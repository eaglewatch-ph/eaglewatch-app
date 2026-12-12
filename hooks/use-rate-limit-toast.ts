'use client'

import { useCallback } from 'react'
import { toast } from 'sonner'

type RateLimitErrorShape = {
  error?: string
  message?: string
  retryAfter?: number
}

/**
 * Returns a callback that surfaces a rate-limit error as a Sonner toast and
 * returns true (signaling the caller to bail out). Returns false for
 * non-rate-limit results so the caller can continue normal error handling.
 *
 * Usage:
 *   const handleRateLimit = useRateLimitToast()
 *   const result = await someServerAction(...)
 *   if (handleRateLimit(result)) return
 *   if (result?.error) { toast.error(result.error); return }
 */
export function useRateLimitToast() {
  return useCallback((result: RateLimitErrorShape | null | undefined): boolean => {
    if (result?.error !== 'rate_limit_exceeded') return false
    toast.error(result.message ?? "You're going too fast.", {
      duration: Math.min((result.retryAfter ?? 60) * 1000, 10_000),
      description: 'Form data is preserved. Try again shortly.',
    })
    return true
  }, [])
}
