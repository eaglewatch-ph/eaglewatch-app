// Per-detachment duty-window ↔ IDOF drift cell for the masterlist column + the
// `drifting` filter preset. Plain server helper (NOT 'use server') — reuses the
// pure cores so the column, the Sound-off hint, and the agency anomaly never
// disagree. The DB wrapper bulk-loads IDOFs chunked <=50 in parallel.
import {
  collectDriftingStores, driftSummary, fmtHrs, type DutyWindowInput,
} from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import type { IdofEntry } from '@/types/master-lists'

export type DriftStatus = 'drift' | 'in_sync' | 'none'

export type DriftCell = {
  status: DriftStatus
  /** Sort weight (drift-first): drifting shift count (1|2) > in-sync (0) > none (null = always last). */
  sortValue: number | null
  /** "DS 10h ≠ IDOF 12h · NS 22h ≠ IDOF 10h" — null unless drifting. */
  tooltip: string | null
}

export type DriftInput = DutyWindowInput & { id: string; name: string; status: string }

const NONE: DriftCell = { status: 'none', sortValue: null, tooltip: null }

export function hasExplicitWindow(d: DutyWindowInput): boolean {
  return !!(d.duty_ds_start || d.duty_ds_end || d.duty_ns_start || d.duty_ns_end)
}

/** Drift is computed only for ACTIVE detachments (operational / single_post) AND
 *  those carrying an explicit duty window. A terminated store's stale
 *  window↔IDOF mismatch is unactionable, and the agency anomaly + drift digest
 *  already restrict to active — keeping the masterlist column/filter on the same
 *  scope means the surfaces can never diverge. */
export function isDriftEligible(d: DriftInput): boolean {
  return (DETACHMENT_ACTIVE_STATUSES as readonly string[]).includes(d.status) && hasExplicitWindow(d)
}

/** PURE: per-detachment drift cell from preloaded IDOFs. */
export function buildDriftCells(
  dets: DriftInput[], idofsByDet: Map<string, IdofEntry[]>, today: string,
): Map<string, DriftCell> {
  const out = new Map<string, DriftCell>()
  for (const d of dets) out.set(d.id, NONE)

  const windowDets = dets.filter(isDriftEligible)
  if (windowDets.length === 0) return out

  const stores = collectDriftingStores(windowDets, idofsByDet, { date: today })
  const byDet = new Map<string, typeof stores>()
  for (const s of stores) {
    const arr = byDet.get(s.detachmentId)
    if (arr) arr.push(s); else byDet.set(s.detachmentId, [s])
  }

  for (const d of windowDets) {
    const summary = driftSummary(d, idofsByDet.get(d.id) ?? [], { date: today })
    if (summary.anyDrift) {
      const shifts = byDet.get(d.id) ?? []
      const tooltip = shifts
        .map((s) => `${s.shift.toUpperCase()} ${fmtHrs(s.windowHours)}h ≠ IDOF ${s.idofRates.map((r) => `${fmtHrs(r)}h`).join(', ')}`)
        .join(' · ')
      out.set(d.id, { status: 'drift', sortValue: shifts.length || 1, tooltip })
    } else if (summary.inSync) {
      out.set(d.id, { status: 'in_sync', sortValue: 0, tooltip: null })
    }
  }
  return out
}

export function driftingIdSet(cells: Map<string, DriftCell>): Set<string> {
  const set = new Set<string>()
  for (const [id, c] of cells) if (c.status === 'drift') set.add(id)
  return set
}

/**
 * Plain-array drift reader for cross-RSC-boundary use. Returns the ids of
 * drifting detachments among `rows`. Caller rebuilds a Set client-side.
 * Active-only via loadDetachmentDrift's internal isDriftEligible gate.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function driftingIdsForRows(
  supabase: any,
  rows: DriftInput[],
  today: string,
): Promise<string[]> {
  const cells = await loadDetachmentDrift(supabase, rows, today)
  return [...driftingIdSet(cells)]
}

/** DB wrapper: bulk-load permanent, date-effective IDOFs (chunked <=50,
 *  parallel) for explicit-window detachments, then buildDriftCells. A failed
 *  chunk degrades those stores to 'none' rather than throwing. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function loadDetachmentDrift(
  supabase: any, dets: DriftInput[], today: string,
): Promise<Map<string, DriftCell>> {
  const windowDets = dets.filter(isDriftEligible)
  if (windowDets.length === 0) return buildDriftCells(dets, new Map(), today)

  const ids = windowDets.map((d) => d.id)
  const chunks: string[][] = []
  for (let i = 0; i < ids.length; i += 50) chunks.push(ids.slice(i, i + 50))

  const results = await Promise.all(chunks.map((chunk) =>
    supabase.from('idof_entries').select('*')
      .in('detachment_id', chunk)
      .eq('post_type', 'permanent') // increases AND decreases: the drift rule nets cancellations out
      .lte('start_date', today).or(`end_date.is.null,end_date.gte.${today}`),
  ))

  const idofsByDet = new Map<string, IdofEntry[]>()
  for (const { data } of results) {
    for (const row of (data ?? []) as IdofEntry[]) {
      const arr = idofsByDet.get(row.detachment_id)
      if (arr) arr.push(row); else idofsByDet.set(row.detachment_id, [row])
    }
  }
  return buildDriftCells(dets, idofsByDet, today)
}
