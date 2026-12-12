// lib/store-shifts/idof-basis.ts
// IDOF-derived shift basis for clients whose duty windows are largely missing
// (config basis 'windows-first-idof-fallback', spec §4.3). Derives per-shift
// post presence from the COUNT ledger (idof_entries, plus the saved-count stand-in for an
// active store no permanent IDOF covers, invariant #3) and hours from the REAL idof_entries
// rows only. IDOFs carry hours only, no clock times,
// so derived rows have window: null — times are never invented.
import type { IdofEntry } from '@/types/master-lists'
import { isSavedCountStandIn, shiftHasPost } from '@/app/dashboard/admin/master-lists/stores/duty-utils'

export type IdofShiftKey = 'day' | 'night'

/** One derived post row; structurally a subset of shift-count's StoreShiftRow
 *  (which spreads these rows in — kept structural to avoid an import cycle). */
export interface IdofShiftRow {
  detachmentId: string
  store: string
  city: string | null
  region: string
  shift: IdofShiftKey
  hours: number
  window: null
  basis: 'idof'
}

/** Distinct authorized IDOF hours_per_day rates contributing to a shift today.
 *  (Relocated verbatim from manpower-rollup.ts, where it was private — it is
 *  shared by the rollup drift check and the IDOF-basis derivation.) */
export function distinctIdofHours(idofs: IdofEntry[], shift: IdofShiftKey, refDate: string): number[] {
  const dsKeys = ['sun_ds_count', 'mon_ds_count', 'tue_ds_count', 'wed_ds_count', 'thu_ds_count', 'fri_ds_count', 'sat_ds_count']
  const nsKeys = ['sun_ns_count', 'mon_ns_count', 'tue_ns_count', 'wed_ns_count', 'thu_ns_count', 'fri_ns_count', 'sat_ns_count']
  const keys = shift === 'day' ? dsKeys : nsKeys
  const set = new Set<number>()
  for (const e of idofs) {
    if (isSavedCountStandIn(e)) continue // count-only stand-in: no hours of its own (would read as a fake 12h rate)
    if (e.request_type !== 'increase' || e.post_type !== 'permanent') continue
    if (e.start_date && refDate < e.start_date) continue
    if (e.end_date && refDate > e.end_date) continue
    const r = e as unknown as Record<string, number | null>
    if (keys.some((k) => Number(r[k] ?? 0) > 0)) set.add(Number(e.hours_per_day) || 12)
  }
  return [...set].sort((a, b) => a - b)
}

/** Derive per-shift rows for a detachment with NO explicit duty windows.
 *  shiftHasPost nets increase−decrease across the whole week (incl. temporary
 *  posts); hours come from the permanent-increase rates. */
export function deriveIdofShiftRows(
  det: { id: string; name: string; city: string | null },
  region: string,
  idofs: IdofEntry[],
  refDate: string,
  /** The count ledger (countLedgerForStore) used for post presence; defaults to the real rows. Hours always use `idofs`. */
  countIdofs: IdofEntry[] = idofs,
): IdofShiftRow[] {
  const rows: IdofShiftRow[] = []
  for (const shift of ['day', 'night'] as const) {
    if (!shiftHasPost(countIdofs, shift === 'day' ? 'ds' : 'ns', refDate)) continue
    const rates = distinctIdofHours(idofs, shift, refDate)
    rows.push({
      detachmentId: det.id,
      store: det.name,
      city: det.city,
      region,
      shift,
      // lowest distinct permanent rate; 12 only when a live post has no
      // permanent-increase rate at all (temporary-only) — mirrors the
      // `|| 12` default inside distinctIdofHours.
      hours: rates[0] ?? 12,
      window: null,
      basis: 'idof',
    })
  }
  return rows
}
