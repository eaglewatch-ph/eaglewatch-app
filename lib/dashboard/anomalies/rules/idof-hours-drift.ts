// Agency-wide drift anomaly: active detachments (all clients) whose EXPLICIT
// duty-window length disagrees with the authorized IDOF hours. Reuses the same
// pure core as the Manpower "Resolve all drift" banner (collectDriftingStores).
// Not time-gated — this is a static data-consistency check, not a live-ops one.

import type { AnomalyRule, AnomalyResult, AnomalyItem, AnomalyCtx } from '../types'
import {
  collectDriftingStores, fmtHrs, type DriftingStore, type DutyWindowInput,
} from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import type { IdofEntry } from '@/types/master-lists'
import { readIdofValidOn } from '../shared-reads'

const KEY = 'idof-hours-drift'
const LABEL = 'Duty window ≠ IDOF hours'
const DRILL_HREF = '/dashboard/admin/anomalies/idof-hours-drift'

export const DRIFT_ANOMALY_LABEL = LABEL

/** Pure: drifting store-shifts → anomaly rows (one row per store-shift). */
export function buildDriftAnomalyItems(stores: DriftingStore[]): AnomalyItem[] {
  return stores.map((s) => ({
    id: `${s.detachmentId}:${s.shift}`,
    name: s.name,
    subText: `${s.shift.toUpperCase()} window ${fmtHrs(s.windowHours)}h ≠ IDOF ${s.idofRates.map((r) => `${fmtHrs(r)}h`).join(', ')}`,
    href: `/dashboard/admin/clients/detachments/${s.detachmentId}`,
    severity: 'warn' as const,
  }))
}

const EMPTY_OK: AnomalyResult = {
  key: KEY, label: LABEL, classification: 'manhour',
  count: 0, severity: 'ok', items: [], drillHref: DRILL_HREF,
}
const UNAVAILABLE: AnomalyResult = { ...EMPTY_OK, unavailable: true }

type DetRow = DutyWindowInput & { id: string; name: string }

/** Shared with the drill page: load the drifting store-shifts (the structured
 *  data the resolve flow needs), or null on a DB error. */
export async function loadDriftingStores(ctx: AnomalyCtx): Promise<DriftingStore[] | null> {
  const { supabase, today } = ctx
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any

  const { data: detData, error: detErr } = await sb
    .from('detachments')
    .select('id, name, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end, shift_cutoff_time')
    .in('status', [...DETACHMENT_ACTIVE_STATUSES])
    .or('duty_ds_start.not.is.null,duty_ds_end.not.is.null,duty_ns_start.not.is.null,duty_ns_end.not.is.null')
  if (detErr) return null
  const dets: DetRow[] = (detData ?? []) as DetRow[]
  if (dets.length === 0) return []

  // Shared read of every valid permanent + temporary IDOF row (also used by understaffed); this rule keeps the
  // permanent-increase rows of its own detachments, exactly what its per-chunk query selected.
  const { data: idofData, error } = await readIdofValidOn(supabase, today)
  if (error) return null
  const detIdSet = new Set(dets.map((d) => d.id))
  const idofsByDet = new Map<string, IdofEntry[]>()
  for (const row of (idofData ?? []) as IdofEntry[]) {
    if (row.post_type !== 'permanent' || row.request_type !== 'increase' || !detIdSet.has(row.detachment_id)) continue
    const arr = idofsByDet.get(row.detachment_id)
    if (arr) arr.push(row); else idofsByDet.set(row.detachment_id, [row])
  }
  return collectDriftingStores(dets, idofsByDet, { date: today })
}

export const idofHoursDriftRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: 'manhour',

  async compute(ctx: AnomalyCtx): Promise<AnomalyResult> {
    const stores = await loadDriftingStores(ctx)
    if (stores === null) return UNAVAILABLE
    const items = buildDriftAnomalyItems(stores)
    return {
      key: KEY, label: LABEL, classification: 'manhour',
      count: items.length,
      severity: items.length > 0 ? 'warn' : 'ok',
      items, drillHref: DRILL_HREF,
    }
  },
}
