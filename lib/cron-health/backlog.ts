import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import type { BacklogKind } from './types'
import type { PartialFailure } from './run-result'
import { isMissingObjectCode } from './db-error'

/** What a backlog read gives a row: the text appended to its Detail, and (for a queue that can fail) the stuck state that makes the row `failing` through the partial-failure path.
 *  `unreadable` = the read FAILED (error, bad shape, throw), so "not stuck" proves nothing and the watchdog holds an open episode. A missing function (its migration not applied or
 *  rolled back) is NOT unreadable: there is no queue to read, so recovery may clear. */
export type BacklogRead = { suffix: string; stuck: PartialFailure | null; unreadable: boolean }

/** One row of public.renewal_sweep_backlog() (service-role only). */
export type RenewalBacklog = { pending: number; due_now: number; oldest: string | null }

/** The text appended to a row's Detail. Pure. `null` = the count could not be read. */
export function formatBacklog(b: RenewalBacklog | null): string {
  if (!b) return '· backlog count unavailable'
  if (b.pending <= 0) return '· none pending'
  const noun = b.pending === 1 ? 'scan' : 'scans'
  return `· ${b.pending} ${noun} pending sweep (${b.due_now} due tonight)`
}

/** A count PostgREST sent: a number, or a numeric string. null / undefined / '' are NOT zero (Number(null) is 0), so they reject. */
function parseCount(v: unknown): number | null {
  if (typeof v === 'string') { if (v.trim() === '') return null } else if (typeof v !== 'number') return null
  const n = Number(v)
  return Number.isInteger(n) && n >= 0 ? n : null
}

function parseRow(data: unknown): RenewalBacklog | null {
  const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null | undefined
  if (!row) return null
  const pending = parseCount(row.pending)
  const due = parseCount(row.due_now)
  if (pending === null || due === null) return null
  return { pending, due_now: due, oldest: typeof row.oldest === 'string' ? row.oldest : null }
}

/** One row of public.dtr_flags_queue_health() (service-role only, EW #70): `failing_keys` = site-dates whose recompute errored 3 times in a row. */
export type DtrQueueHealth = { pending: number; oldest: string | null; failing_keys: number; first_sqlstate: string | null }

/** An unprocessed DTR flag ticket older than this makes the row failing (owner decision 2026-12-13): the drain runs every minute and retries a stuck key every 10 minutes. */
export const DTR_QUEUE_MAX_AGE_MS = 2 * 3600_000

/** The Detail suffix of the DTR flag queue. Pure. `null` = unreadable. */
export function formatDtrQueue(h: DtrQueueHealth | null): string {
  if (!h) return '· backlog count unavailable'
  return h.pending <= 0 ? '· none queued' : `· ${h.pending} queued`
}

/** The stuck state of the DTR flag queue, or null when it is healthy. Pure: `nowMs` is a parameter. A failing key wins (it carries the code); else a ticket older than DTR_QUEUE_MAX_AGE_MS is `errors: 0` (the wording says "oldest ticket"). */
export function dtrQueueStuck(h: DtrQueueHealth, nowMs: number): PartialFailure | null {
  if (h.failing_keys >= 1) return { errors: h.failing_keys, firstSqlstate: h.first_sqlstate }
  const oldestMs = h.oldest ? Date.parse(h.oldest) : NaN
  if (Number.isFinite(oldestMs) && nowMs - oldestMs > DTR_QUEUE_MAX_AGE_MS) return { errors: 0, firstSqlstate: null }
  return null
}

function parseDtrHealth(data: unknown): DtrQueueHealth | null {
  const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null | undefined
  if (!row) return null
  const pending = parseCount(row.pending)
  const failing = parseCount(row.failing_keys)
  if (pending === null || failing === null) return null
  // a present but unparsable timestamp is an unreadable answer, not "no oldest" (it would hide the 2 h rule)
  if (row.oldest != null && (typeof row.oldest !== 'string' || !Number.isFinite(Date.parse(row.oldest)))) return null
  // the code is a SQLSTATE, never text: anything else is dropped
  const code = typeof row.first_sqlstate === 'string' && /^[0-9A-Z]{5}$/.test(row.first_sqlstate) ? row.first_sqlstate : null
  return { pending, oldest: typeof row.oldest === 'string' ? row.oldest : null, failing_keys: failing, first_sqlstate: code }
}

/** Reads the backlog for a row that declares one: the Detail suffix and, for a queue that can fail, its stuck state. NEVER throws: any failure
 *  (missing function, RPC error, rejected call, no service-role env) becomes "· backlog count unavailable", no stuck state (no alert, as for a run result
 *  that cannot be read; `unreadable` tells a failed read from a missing function) and a console warning, like the module's other degraded reads — the Cron health page must always render. */
export async function readBacklog(kind: BacklogKind, nowMs: number = Date.now()): Promise<BacklogRead> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sb = createAdminClient() as any
    if (kind === 'dtr-flags-queue') {
      const { data, error } = await sb.rpc('dtr_flags_queue_health')
      if (error) return backlogRpcFailed(kind, error)
      const parsed = parseDtrHealth(data)
      if (!parsed) throw new Error('unexpected result shape')
      return { suffix: formatDtrQueue(parsed), stuck: dtrQueueStuck(parsed, nowMs), unreadable: false }
    }
    const { data, error } = await sb.rpc('renewal_sweep_backlog')
    if (error) return backlogRpcFailed(kind, error)
    const parsed = parseRow(data)
    if (!parsed) throw new Error('unexpected result shape')
    return { suffix: formatBacklog(parsed), stuck: null, unreadable: false }
  } catch (e) {
    console.warn('[cron-health] backlog read failed', { kind, error: e })
    return { suffix: formatBacklog(null), stuck: null, unreadable: true }
  }
}

/** An RPC that answered with an error: a missing function is "no queue" (readable, nothing stuck); anything else is a failed read. Constant log, no error text. */
function backlogRpcFailed(kind: BacklogKind, error: { code?: string }): BacklogRead {
  const missing = isMissingObjectCode(error)
  if (missing) console.warn('[cron-health] backlog function is not installed', { kind, code: error.code ?? 'unknown' })
  else console.warn('[cron-health] backlog read failed', { kind, code: error.code ?? 'unknown' })
  return { suffix: formatBacklog(null), stuck: null, unreadable: !missing }
}
