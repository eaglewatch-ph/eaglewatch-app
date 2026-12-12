// lib/dashboard/doc201-backlog-rising.ts
//
// Shared reader for the doc201-backlog-rising anomaly rule: one call to
// `doc201_expired_history_by_detachment(p_start, p_today)`, which returns the
// monthly expired-backlog total for EVERY detachment.
//
// `p_start` is DOC201_HISTORY_EXACT_FROM_MONTH, not the table's Jan-2026 start:
// the estimate months slope upward on their own (see lib/doc201/backlog-rising.ts)
// and asking for them would only give the fold rows it must throw away.
//
// Detachment names come from a second small read rather than a join in the RPC —
// the function groups by detachment_id and adding a name column would put a join
// inside a query that already cross-joins every record against every month.

import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { DOC201_HISTORY_EXACT_FROM_MONTH } from '@/lib/doc201/expired-history'
import {
  findRisingBacklogs, type BacklogSeriesPoint, type RisingBacklog,
} from '@/lib/doc201/backlog-rising'

/* eslint-disable @typescript-eslint/no-explicit-any */

export type RisingBacklogRow = RisingBacklog & { detachmentName: string }

export async function getRisingBacklogDetachments(
  supabase: any,
  today: string,
): Promise<{ rows: RisingBacklogRow[]; readiness: ReturnType<typeof findRisingBacklogs>['readiness'] }> {
  // PAGED. The RPC returns (detachments × exact months) rows — ~488 today, but
  // it grows by ~244 every month and PostgREST's server-side max-rows cap
  // (1000) truncates an RPC result set exactly as silently as a table read.
  // `(det_id, month)` is unique, so the ordering is total and OFFSET paging
  // cannot skip or duplicate a row.
  const data = await fetchAllRows<any>(
    () => supabase
      .rpc('doc201_expired_history_by_detachment', {
        p_start: `${DOC201_HISTORY_EXACT_FROM_MONTH}-01`,
        p_today: today,
      })
      .order('det_id', { ascending: true })
      .order('month', { ascending: true }),
    1000,
    // The caller's own (det_id, month) ordering IS unique, so no extra
    // tiebreak column is needed — and the RPC has no `id` to append anyway.
    { tiebreak: null },
  )

  const byDetachment = new Map<string, BacklogSeriesPoint[]>()
  for (const r of data as any[]) {
    if (!r.det_id) continue
    const list = byDetachment.get(r.det_id) ?? []
    list.push({ month: r.month as string, count: Number(r.expired_count) })
    byDetachment.set(r.det_id, list)
  }

  const { rising, readiness } = findRisingBacklogs(byDetachment)
  if (rising.length === 0) return { rows: [], readiness }

  // Only the flagged sites need a name — a handful, never the whole table.
  const names = new Map<string, string>()
  const detRows = await selectInChunks<{ id: string; name: string }>(
    rising.map((r) => r.detachmentId),
    (chunk) => supabase.from('detachments').select('id, name').in('id', chunk),
  )
  for (const d of detRows) names.set(d.id, d.name)

  return {
    rows: rising.map((r) => ({ ...r, detachmentName: names.get(r.detachmentId) ?? 'Unknown' })),
    readiness,
  }
}
