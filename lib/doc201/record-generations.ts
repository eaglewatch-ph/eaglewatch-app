// lib/doc201/record-generations.ts
// The version token (generation) of a page of document records, for the surfaces that list records from a VIEW that does not carry it
// (the Expiring Files "All records" table). The edit dialog sends it back as the compare-and-swap key, so it must be the value the
// page was rendered with: read in the same request as the rows, never lazily on click.

import { selectAllInChunks } from '@/lib/supabase/chunked-in'

/** record id -> generation. A record that vanished or an unreadable row maps to nothing (the dialog then writes unchecked). */
export async function loadRecordGenerations(supabase: any, recordIds: string[]): Promise<Map<string, string>> {
  const ids = [...new Set(recordIds)]
  const rows = await selectAllInChunks<{ id: string; generation: string | null }>(
    ids,
    (chunk) => supabase.from('employee_document_records').select('id, generation').in('id', chunk),
  )
  const out = new Map<string, string>()
  for (const r of rows) if (r.generation) out.set(r.id, r.generation)
  return out
}

/**
 * record id -> status (and claim_id) of the submission its pending marker points at, for the records of a page that carry a marker (the view
 * does not carry it). The embed is disambiguated by the marker column (h26). A record whose read failed maps to nothing: markerBlocksDelete then
 * treats the status as unknown and keeps Delete hidden (the server stays the authority either way).
 */
export async function loadMarkerStatuses(supabase: any, recordIds: string[]): Promise<Map<string, { status: string; claimId: string | null }>> {
  const ids = [...new Set(recordIds)]
  const rows = await selectAllInChunks<{ id: string; doc201_renewal_submissions: { status: string; claim_id: string | null } | null }>(
    ids,
    (chunk) => supabase.from('employee_document_records').select('id, doc201_renewal_submissions!pending_renewal_id(status, claim_id)').in('id', chunk),
  )
  const out = new Map<string, { status: string; claimId: string | null }>()
  for (const r of rows) {
    const s = r.doc201_renewal_submissions
    if (s?.status) out.set(r.id, { status: s.status, claimId: s.claim_id ?? null })
  }
  return out
}
