// lib/doc201/renewal-events.ts
//
// Shared pieces for the three "Renewed list" readers (admin overview Renewed tab, its CSV export, supervisor portal
// Newly Renewed tab). A renewal is an `employee_document_events` row that is EITHER kind = 'renewed' (import or
// approved portal submission) OR a HAND renewal: a `manual_edit` that moved an expired document's expiry into the
// future (isHandRenewal in measured-flow.ts, the TS twin of the SQL rule).
//
// PostgREST cannot express the hand rule (two columns against a Manila-day derived from created_at), so the readers
// narrow by kind (index idx_ede_kind_created) and filter on the computed field `doc201_is_renewal`, a row function
// created in supabase/migrations/20261104180000_doc201_renewal_field_and_type_guard.sql. Server-side filtering keeps
// the exact count and the page boundaries of the paginated overview honest.

/** `kind` values a Renewed list reads; the computed field then drops the manual edits that are not renewals. */
export const DOC201_RENEWAL_READ_KINDS = ['renewed', 'manual_edit'] as const

/** PostgREST computed field (row function on employee_document_events); filter with `.eq(DOC201_RENEWAL_FIELD, true)`. */
export const DOC201_RENEWAL_FIELD = 'doc201_is_renewal'

export type Doc201RenewalSource = 'import' | 'renewal' | 'hand'

/** Where a renewal came from: a person's hand edit, an approved portal submission, or a biweekly import. */
export function renewalSourceOf(e: { kind: string; submission_id?: string | null }): Doc201RenewalSource {
  if (e.kind === 'manual_edit') return 'hand'
  return e.submission_id ? 'renewal' : 'import'
}

/** Chip order for every source filter ("All" is the absent value). */
export const DOC201_RENEWAL_SOURCES: readonly Doc201RenewalSource[] = ['hand', 'import', 'renewal']

/** Chip text per source; one vocabulary for the profile history, the admin Renewed section and the portal tab. */
export const DOC201_RENEWAL_SOURCE_CHIP_LABELS: Record<Doc201RenewalSource, string> = {
  hand: 'By hand',
  import: 'Import',
  renewal: 'Renewal',
}

/** Noun phrase for an empty filtered list ("No by-hand renewals in the last 14 days."). */
export const DOC201_RENEWAL_SOURCE_EMPTY_NOUN: Record<Doc201RenewalSource, string> = {
  hand: 'by-hand renewals',
  import: 'import renewals',
  renewal: 'guard-submitted renewals',
}

/** Allowlist parse for an untrusted source filter (URL param, server-action argument): anything else is "all" (null). */
export function parseRenewalSource(v: unknown): Doc201RenewalSource | null {
  return DOC201_RENEWAL_SOURCES.find((s) => s === v) ?? null
}

/** How many events the employee profile's 201-history loader reads; the list says "Latest N entries" at exactly N. */
export const DOC201_PROFILE_EVENT_CAP = 100

/** Narrow an `employee_document_events` query (already limited to DOC201_RENEWAL_READ_KINDS) to one source, mirroring
 *  renewalSourceOf in SQL terms: hand = manual_edit; renewal = renewed with a submission; import = renewed without one.
 *  Absent/null source = no narrowing. */
export function applyRenewalSourceFilter<Q extends { eq: (c: string, v: string) => Q; not: (c: string, op: string, v: unknown) => Q; is: (c: string, v: null) => Q }>(
  query: Q,
  source: Doc201RenewalSource | null | undefined,
): Q {
  if (source === 'hand') return query.eq('kind', 'manual_edit')
  if (source === 'renewal') return query.eq('kind', 'renewed').not('submission_id', 'is', null)
  if (source === 'import') return query.eq('kind', 'renewed').is('submission_id', null)
  return query
}
