import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import type { MonitoredCron } from './types'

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

/** Reads the backlog for a row that declares one and returns the Detail suffix. NEVER throws: any failure
 *  (missing function, RPC error, rejected call, no service-role env) becomes "· backlog count unavailable" and
 *  a console warning, like the module's other degraded reads — the Cron health page must always render. */
export async function readBacklogSuffix(kind: NonNullable<MonitoredCron['backlog']>): Promise<string> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sb = createAdminClient() as any
    const { data, error } = await sb.rpc('renewal_sweep_backlog')
    if (error) throw new Error(error.message ?? 'rpc error')
    const parsed = parseRow(data)
    if (!parsed) throw new Error('unexpected result shape')
    return formatBacklog(parsed)
  } catch (e) {
    console.warn('[cron-health] backlog read failed', { kind, error: e })
    return formatBacklog(null)
  }
}
