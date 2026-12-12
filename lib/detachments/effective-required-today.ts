// lib/detachments/effective-required-today.ts
// POOLED requirement and on-duty for every active pool, read live for one date, from ONE membership read.
//
// Required is the EFFECTIVE count (permanent + temporary IDOF lines, jointly clamped per shift, summed over the
// pool's members — spec §4 neededToday), read live from idof_entries' canonical per-shift columns: the snapshot's
// regular_* / augment_* columns are unclamped and lag a nightly compute (see 20260925090000). On-duty is the D3
// count from the SAME membership read (getCoverageForDetachments), so the two can never disagree: the old cards mixed a live
// requirement with the snapshot's on-duty, and after an unlink between snapshot runs the stamped main still held the
// former sub's guards while the sub counted them again (18 guards from 12 employees).
//
// Shared by the "IDOF gaps right now" and "Lacking regular guards" dashboard cards so they cannot disagree with
// each other, the coverage-health snapshot or the map pins (owner decision 2026-09-24: operational verdicts judge
// against permanent + temporary).
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { getCoverageForDetachments } from '@/lib/detachments/coverage'

type ActiveDetRow = {
  id: string
  name: string
  parent_detachment_id: string | null
  clients: { name: string | null } | Array<{ name: string | null }> | null
}

export type PooledCoverageAllEntry = {
  name: string
  clientName: string | null
  required: number
  onDuty: number
  incoming: number
  subCount: number
}

/** One entry per active POOL, keyed by the main's id (a sub never has its own entry). Throws on any read error. */
export async function loadPooledCoverageAll(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Supabase client boundary
  supabase: any,
  today: string,
): Promise<Map<string, PooledCoverageAllEntry>> {
  // ~630 rows: past PostgREST's 1,000-row cap soon enough, so page them.
  const rows = await fetchAllRows<ActiveDetRow>(() =>
    supabase.from('detachments')
      .select('id, name, parent_detachment_id, clients!client_id(name)')
      .in('status', [...DETACHMENT_ACTIVE_STATUSES]))
  const out = new Map<string, PooledCoverageAllEntry>()
  if (rows.length === 0) return out
  const cov = await getCoverageForDetachments(supabase, rows.map((r) => r.id), today)
  for (const r of rows) {
    const e = cov.get(r.id)
    if (!e || e.kind !== 'own') continue // a sub's numbers are its main's
    const client = Array.isArray(r.clients) ? (r.clients[0] ?? null) : r.clients
    out.set(r.id, {
      name: r.name,
      clientName: client?.name ?? null,
      required: e.authorized,
      onDuty: e.onDuty,
      incoming: e.incoming,
      subCount: e.subIds.length,
    })
  }
  return out
}
