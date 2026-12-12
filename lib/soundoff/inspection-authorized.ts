import type { SupabaseClient } from '@supabase/supabase-js'
import { idofCoversStore, requiredGuardsForStore } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { addDaysPHT, dayOfWeekPHT } from '@/lib/datetime/pht'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import type { IdofEntry } from '@/types/master-lists'

const DOW = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const
// Exactly the columns the per-store source rule and requiredGuardsForStore read.
const IDOF_COLUMNS = [
  'id', 'detachment_id', 'request_type', 'post_type', 'start_date', 'end_date',
  ...DOW.map((d) => `${d}_ds_count`),
  ...DOW.map((d) => `${d}_ns_count`),
].join(', ')

export interface InspectionStoreCounts {
  id: string
  ds_count: number | null
  ns_count: number | null
  /** The store's start date: its saved count applies from it (NULL = every date). Required so a loader that forgets it fails typecheck. */
  start_date: string | null
  augment_count: number | null
}

/**
 * Does the store carry any authorized guard post this week? Per-STORE source rule
 * (CLAUDE.md invariant #3): a store with a PERMANENT IDOF is decided by the IDOF
 * ledger (so an IDOF that nets to 0 — e.g. a permanent decrease cancelling the post —
 * is NOT authorized, whatever the stale static columns say); any other store (none, or
 * only temporary rows) uses its static ds_count + ns_count with the live temporary
 * delta on top, plus augment_count.
 */
export function hasAuthorizedPost(store: InspectionStoreCounts, idofs: IdofEntry[], today: string): boolean {
  // Whole-week scan, not today's weekday: a store with no Sunday post is still guarded on Sundays.
  // requiredGuardsForStore nets permanent + temporary (ledger) or static + temporary (no permanent IDOF)
  // jointly per shift: a post cancelled by a week-long temporary reduction is unguarded.
  const extra = idofCoversStore(idofs) ? 0 : (store.augment_count ?? 0)
  const dow = dayOfWeekPHT(today)
  for (let i = 0; i < 7; i++) {
    if (requiredGuardsForStore(idofs, addDaysPHT(today, i - dow), store) + extra > 0) return true
  }
  return false
}

/**
 * Adds `has_authorized` to each store for the inspection dashboards' "Unguarded
 * Posts" list. Loads the stores' IDOF rows chunked by store id (never 100+ ids
 * in one `.in`) and pages each chunk; a failed read throws (the caller shows
 * its fixed retry text) rather than marking every store unguarded.
 */
export async function withHasAuthorized<S extends InspectionStoreCounts>(
  supabase: SupabaseClient,
  stores: S[],
  today: string,
): Promise<Array<S & { has_authorized: boolean }>> {
  const rows = await selectAllInChunks<IdofEntry>(stores.map((s) => s.id), (chunk) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('idof_entries').select(IDOF_COLUMNS).in('detachment_id', chunk))
  const byStore = new Map<string, IdofEntry[]>()
  for (const r of rows) {
    const list = byStore.get(r.detachment_id)
    if (list) list.push(r)
    else byStore.set(r.detachment_id, [r])
  }
  return stores.map((s) => ({ ...s, has_authorized: hasAuthorizedPost(s, byStore.get(s.id) ?? [], today) }))
}
