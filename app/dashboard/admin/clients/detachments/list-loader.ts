// The list page's three unbounded detachment-table reads, each paged with fetchAllRows.
//
// PostgREST caps every response at 1,000 rows, so a single `await query` silently truncates: the list, its
// section totals and the facet counts would disagree with "select all matching" (bulk-actions.ts pages with
// fetchAllRows too). Every read here gets a FRESH builder per page and a unique `id` tiebreak (fetchAllRows
// appends it after the caller's ordering), so pages cannot overlap or drop rows. Plain helpers — NOT 'use server'.
// Sorting stays JS-side in page.tsx, so the added order('id') only makes tie order deterministic.

import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { applyDetachmentFilters, readRowsOrThrow, type FilterClient, type FilterCtx } from '@/lib/detachments/apply-filters'
import type { DetachmentFilter } from '@/lib/detachments/filter'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = { from: (table: string) => any }

export const LIST_SELECT =
  'id, detachment_id, name, area, city, status, client_id, contact_number, email, address_1, address_2, uniform_type, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end, shift_cutoff_time, start_date, end_date, client_email_recipients, primary_contact, latitude, longitude, is_dar_enabled, parent_detachment_id, clients(id, name, client_number, client_groups(id, name))'

/**
 * The company list the page needs for q-token matching AND the company options. Paged + error-checked like its
 * sibling reads: a failed read propagates to the error boundary instead of silently dropping the client-name /
 * Client ID branch of the search. Ordered by name, id as tiebreak. client_number is selected here so the list
 * matches by Client ID exactly like the export, bulk and map loaders (client-number-search-parity.test.ts).
 */
export async function loadClientListForSearch(db: Db): Promise<(FilterClient & { logo_url: string | null })[]> {
  return readRowsOrThrow<FilterClient & { logo_url: string | null }>(
    'the client list', () => db.from('clients').select('id, name, logo_url, client_number, client_group_id').order('name'),
  )
}

/** The Client Groups for the Group filter's options and chip name (id + name, by name). Paged + error-checked like the client list. */
export async function loadClientGroupsForFilter(db: Db): Promise<{ id: string; name: string }[]> {
  return readRowsOrThrow<{ id: string; name: string }>(
    'the client groups', () => db.from('client_groups').select('id, name').order('name'),
  )
}

/** Every detachment matching the query-level filters (not just the first 1,000). */
export async function loadFilteredDetachmentRows<T>(db: Db, filter: DetachmentFilter, ctx: FilterCtx): Promise<T[]> {
  // pii-read: service-role — DetachmentsContent passes the admin client after requireAdmin() in detachments/page.tsx
  return fetchAllRows<T>(() => applyDetachmentFilters(db.from('detachments').select(LIST_SELECT), filter, ctx))
}

/** Ids of detachments that have at least one IDOF row (drives hasIdof / completeness) — thousands of rows on prod. */
export async function loadIdofDetachmentIds(db: Db): Promise<Set<string>> {
  const rows = await fetchAllRows<{ detachment_id: string | null }>(() => db.from('idof_entries').select('id, detachment_id'))
  return new Set(rows.map((r) => r.detachment_id).filter((x): x is string => !!x))
}

export type FacetRow = {
  id: string
  name: string
  parent_detachment_id: string | null
  area: string | null
  city: string | null
  client_id: string | null
}

/**
 * One scan of the whole universe feeding the area / city / company facets and their counts AND the Name pills
 * ("Sub of {main}" / "Main · N subs", from id + name + parent_detachment_id) — independent of the list filter, so a
 * filter can't hide the other end of a link. Paged (id tiebreak).
 */
export async function loadFacetRows(db: Db): Promise<FacetRow[]> {
  return fetchAllRows<FacetRow>(() => db.from('detachments').select('id, name, parent_detachment_id, area, city, client_id'))
}
