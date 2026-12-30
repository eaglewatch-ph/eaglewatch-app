// lib/store-shifts/idof-basis.ts
// IDOF-derived shift basis for clients whose duty windows are largely missing
// (config basis 'windows-first-idof-fallback', spec §4.3). Derives per-shift
// post presence from the COUNT ledger (idof_entries, plus the saved-count stand-in for an
// active store no permanent IDOF covers, invariant #3) and hours from the REAL idof_entries
// rows only. IDOFs carry hours only, no clock times,
// so derived rows have window: null — times are never invented.
import type { IdofEntry } from '@/types/master-lists'
import { idofRatesForShift, shiftHasPost } from '@/app/dashboard/admin/master-lists/stores/duty-utils'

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

/** Distinct authorized IDOF hours_per_day rates contributing to a shift on `refDate`
 *  (idofRatesForShift, the one rule: cancelled rates are netted out). */
export function distinctIdofHours(idofs: IdofEntry[], shift: IdofShiftKey, refDate: string): number[] {
  return idofRatesForShift(idofs, shift === 'day' ? 'ds' : 'ns', refDate)
}

/** Derive per-shift rows for a detachment with NO explicit duty windows.
 *  shiftHasPost nets increase−decrease across the whole week (incl. temporary
 *  posts); hours come from the live permanent rates. */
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
      // lowest live permanent rate; 12 only when a live post has no
      // permanent rate at all (temporary-only) — mirrors the
      // `|| 12` default of idofRatesForShift.
      hours: rates[0] ?? 12,
      window: null,
      basis: 'idof',
    })
  }
  return rows
}
