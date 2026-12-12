import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import * as Sentry from '@sentry/nextjs'

export type RateLimitResult =
  | { allowed: true; remaining: number }
  | { allowed: false; retryAfter: number; limit: number }

export async function checkRateLimit(opts: {
  key: string
  limit: number
  windowSeconds: number
  /** Optional deadline/cancel for the RPC; an abort fails open like any store error. */
  signal?: AbortSignal
  /** Refuse (instead of allowing) when the store cannot confirm the reservation. Default false: every other limit fails open. */
  failClosed?: boolean
}): Promise<RateLimitResult> {
  const unconfirmed = (): RateLimitResult =>
    opts.failClosed
      ? { allowed: false, retryAfter: 60, limit: opts.limit }
      : { allowed: true, remaining: opts.limit }
  try {
    const supabase = createAdminClient()
    const call = supabase.rpc('consume_rate_limit', {
      p_bucket_key: opts.key,
      p_window_seconds: opts.windowSeconds,
      p_limit: opts.limit,
    })
    const { data, error } = await (opts.signal ? call.abortSignal(opts.signal) : call)
    if (error || !data?.[0]) {
      Sentry.captureException(error ?? new Error('rate_limit_no_row'), {
        tags: { component: 'rate-limit', failure_mode: opts.failClosed ? 'fail_closed' : 'fail_open' },
        level: 'warning',
      })
      return unconfirmed()
    }
    const row = data[0] as {
      allowed: boolean
      current_count: number
      retry_after_seconds: number
    }
    return row.allowed
      ? { allowed: true, remaining: Math.max(0, opts.limit - row.current_count) }
      : { allowed: false, retryAfter: row.retry_after_seconds, limit: opts.limit }
  } catch (e) {
    Sentry.captureException(e, {
      tags: { component: 'rate-limit', failure_mode: opts.failClosed ? 'fail_closed' : 'fail_open' },
      level: 'warning',
    })
    return unconfirmed()
  }
}

/**
 * A read-only look at a bucket: would one MORE call be refused right now? Spends nothing. The same weighted count consume_rate_limit decides on
 * (this window + last window * the share of it still in the sliding window). For a caller that must refuse BEFORE an irreversible step (a storage
 * upload) when the real consumption happens later, inside a database function; that later consumption stays the authority, so a lost race here only
 * lets one filing through to it. Fails open: a store error never blocks.
 */
export async function peekRateLimit(opts: { key: string; limit: number; windowSeconds: number; now?: Date }): Promise<RateLimitResult> {
  const open: RateLimitResult = { allowed: true, remaining: opts.limit }
  try {
    const nowMs = (opts.now ?? new Date()).getTime()
    const windowMs = opts.windowSeconds * 1000
    const curStart = Math.floor(nowMs / windowMs) * windowMs
    const prevStart = curStart - windowMs
    const supabase = createAdminClient()
    const { data, error } = await supabase
      .from('rate_limit_buckets')
      .select('window_start, count')
      .eq('bucket_key', opts.key)
      .in('window_start', [new Date(curStart).toISOString(), new Date(prevStart).toISOString()])
    if (error || !data) {
      Sentry.captureException(error ?? new Error('rate_limit_peek_no_data'), { tags: { component: 'rate-limit', failure_mode: 'fail_open' }, level: 'warning' })
      return open
    }
    const countAt = (startMs: number) => data.find((r) => new Date(r.window_start).getTime() === startMs)?.count ?? 0
    const elapsed = (nowMs - curStart) / 1000
    const weighted = countAt(curStart) + 1 + countAt(prevStart) * (1 - elapsed / opts.windowSeconds)
    return weighted > opts.limit
      ? { allowed: false, retryAfter: Math.max(1, Math.ceil(opts.windowSeconds - elapsed)), limit: opts.limit }
      : { allowed: true, remaining: Math.max(0, Math.floor(opts.limit - weighted)) }
  } catch (e) {
    Sentry.captureException(e, { tags: { component: 'rate-limit', failure_mode: 'fail_open' }, level: 'warning' })
    return open
  }
}
