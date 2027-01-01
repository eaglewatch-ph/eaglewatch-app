// The bulk "select all matching" resolver, kept OUT of bulk-actions.ts: that file is 'use server', so every export
// there is a callable endpoint, and this takes the Supabase client as an argument. Plain module — NOT 'use server'.
import { readPinnedDetachmentIds } from '@/lib/dashboard/actions/my-sites'
import { tokenizeDetachmentSearch } from '@/lib/detachment-search-tokens'
import type { DetachmentFilter } from '@/lib/detachments/filter'
import { applyDetachmentFilters, resolveAndApplyPreset, readRowsOrThrow, type FilterClient } from '@/lib/detachments/apply-filters'
import { loadDetachmentDrift, driftingIdSet, type DriftInput } from '@/lib/detachments/drift'
import { todayPHT } from '@/lib/datetime/pht'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { createAdminClient } from '@/lib/supabase/admin'

/**
 * Re-resolve a detachment filter to its matching rows, server-side, through the SAME shared helpers the list
 * page uses (applyDetachmentFilters + resolveAndApplyPreset, then the drifting post-filter), so "select all
 * matching" can never resolve a different set than the page shows — status, area, city, company, relation (main/sub), q, my_sites and
 * every preset (dar_off, no_supervisor, no_commander, understaffed, critically_short, no_client_emails, no_phone, drifting).
 * data_gap is a map-only lens: the list page does not filter on it, so neither does bulk.
 * Returns id+status so callers can build the before-map. No id-array filter beyond the small my_sites pin set.
 * Every caller has already run requireAdmin() and the Clients edit gate: the contact presets filter on columns that
 * only the server reads.
 */
export async function resolveDetachmentRows(
  supabase: any, // eslint-disable-line @typescript-eslint/no-explicit-any
  f: DetachmentFilter,
): Promise<{ id: string; status: string; end_date: string | null }[]> {
  let pinnedIds: string[] = []
  if (f.mySites) {
    pinnedIds = await readPinnedDetachmentIds()
    if (pinnedIds.length === 0) return []
  }

  const qTokens = f.q ? tokenizeDetachmentSearch(f.q) : []
  let clientList: FilterClient[] = []
  // Needed by the q client-name / Client ID branch AND the Client Group post-filter.
  if (qTokens.length > 0 || f.clientGroup) {
    // Paged + error-checked: a failed read throws (callers map it to SELECTION_READ_FAILED) rather than silently
    // dropping the client-name branch of the search or the group filter, which would resolve a different set than
    // the page shows.
    const clients = await readRowsOrThrow<{ id: string; name: string | null; client_number: number | null; client_group_id: string | null }>(
      'the client list', () => supabase.from('clients').select('id, name, client_number, client_group_id'),
    )
    clientList = clients.map((c) => ({ id: c.id, name: c.name ?? '', client_number: c.client_number ?? null, client_group_id: c.client_group_id ?? null }))
  }

  // A FRESH query per page (builders are single-use). PostgREST caps every response at 1,000 rows, so a filter
  // matching more than that (BULK_CAP allows 2,000) is paged with fetchAllRows (unique id tiebreak) — a single
  // read would silently truncate the selection.
  const contactsDb = createAdminClient()
  const buildQuery = () =>
    applyDetachmentFilters(
      contactsDb.from('detachments').select('id, status, end_date, name, client_id, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end, shift_cutoff_time'),
      f,
      { clientList, pinnedIds, qTokens },
    )
  let rows = await fetchAllRows<{ id: string; status: string; end_date: string | null; name: string | null; client_id: string | null;
    duty_ds_start: string | null; duty_ds_end: string | null;
    duty_ns_start: string | null; duty_ns_end: string | null; shift_cutoff_time: string | null }>(buildQuery)

  // JS anti-join / snapshot presets (no_supervisor, no_commander, understaffed, critically_short, no_client_emails 2nd pass) —
  // the page's own helper, so the two can't drift.
  rows = await resolveAndApplyPreset(supabase, rows, f, clientList, contactsDb)

  if (f.preset === 'drifting') {
    const inputs: DriftInput[] = rows.map((r) => ({
      id: r.id, name: r.name ?? '', status: r.status,
      duty_ds_start: r.duty_ds_start, duty_ds_end: r.duty_ds_end,
      duty_ns_start: r.duty_ns_start, duty_ns_end: r.duty_ns_end,
      shift_cutoff_time: r.shift_cutoff_time,
    }))
    const ids = driftingIdSet(await loadDetachmentDrift(supabase, inputs, todayPHT()))
    rows = rows.filter((r) => ids.has(r.id))
  }
  return rows.map((r) => ({ id: r.id, status: r.status, end_date: r.end_date }))
}
