// lib/awol/backfill-queries.ts
// server-only DB reads shared by the sweep's source-3 adoption, the backfill
// workbench page, and the commit action. Kept out of backfill-pure.ts so that
// module stays client-safe.

import 'server-only'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'

/** Latest DTR present work_date per guard, UNBOUNDED lookback. These guards
 *  have been out for months, so the sweep's 90-day windowed chunk query would
 *  miss their last present day. Per-guard .limit(1) queries, 10 concurrent —
 *  populations here are small (pipeline-bypassed guards, trending to zero).
 *  Without options a read error just leaves that guard out of the map. `{ strict: true }` also returns the ids whose
 *  read failed (an error, or an error-less status 0 reply) next to the dates that did read: the Backfill page and the
 *  nightly sweep use it, since a missing date after a failed read would look like "no attendance on record" (#3369). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function getLatestPresentDates(sb: any, guardIds: string[]): Promise<Map<string, string>>
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function getLatestPresentDates(sb: any, guardIds: string[], opts: { strict: true }): Promise<{ dates: Map<string, string>; failedIds: string[] }>
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function getLatestPresentDates(sb: any, guardIds: string[], opts: { strict?: boolean } = {}): Promise<Map<string, string> | { dates: Map<string, string>; failedIds: string[] }> {
  const map = new Map<string, string>()
  const failedIds: string[] = []
  const ids = Array.from(new Set(guardIds.filter(Boolean)))
  for (let i = 0; i < ids.length; i += 10) {
    const chunk = ids.slice(i, i + 10)
    await Promise.all(chunk.map(async (id) => {
      const { data, error, status } = await sb
        .from('dtr_entries')
        .select('work_date')
        .eq('guard_id', id)
        .eq('status', 'present')
        .order('work_date', { ascending: false })
        .limit(1)
        .maybeSingle()
      // An error-less status 0 reply is a network failure, not "no attendance" (same contract as selectInChunksStrict).
      if (error || status === 0) failedIds.push(id)
      if (data?.work_date) map.set(id, data.work_date)
    }))
  }
  return opts.strict ? { dates: map, failedIds } : map
}

/** Set of employee_ids that currently have an OPEN awol_cases row. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function getOpenCaseEmployeeIds(sb: any): Promise<Set<string>> {
  const rows = await fetchAllRows<{ employee_id: string }>(() =>
    sb.from('awol_cases').select('employee_id').is('closed_at', null).order('id'))
  return new Set(rows.map((r) => r.employee_id))
}

/** Set of employee_ids whose most recent case was closed at/after `sinceIso`
 *  (an ISO timestamp). Feeds the source-3 snooze: a guard dismissed within the
 *  grace window isn't re-adopted (and re-notified) the next night. Off-ramp
 *  closes (status corrected) don't matter here — those guards leave the
 *  pipeline-status set, so they're never source-3 candidates anyway. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function getRecentlyClosedCaseEmployeeIds(sb: any, sinceIso: string): Promise<Set<string>> {
  const rows = await fetchAllRows<{ employee_id: string }>(() =>
    sb.from('awol_cases').select('employee_id').gte('closed_at', sinceIso).order('id'))
  return new Set(rows.map((r) => r.employee_id))
}
