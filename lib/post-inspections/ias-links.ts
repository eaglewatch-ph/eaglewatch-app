// lib/post-inspections/ias-links.ts
//
// The finding↔IAS-case link is DERIVED from ias_records(source_type,
// source_id) rather than stored on inspection_findings — same as the AWOL
// sibling (lib/awol/discipline-link.ts). Nothing to keep in sync, and the
// partial unique index guarantees at most one case per finding.

import { selectInChunks } from '@/lib/supabase/chunked-in'

export type IasLinkRef = { id: string; blotterCaseNo: string }

/** Map of inspection_findings.id → linked IAS record, chunk-safe (CLAUDE.md
 *  100-UUID rule). Voided IAS records still count as linked — the unique
 *  index holds the slot; un-voiding is the Discipline Officer's call. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function getIasLinksForFindings(client: any, findingIds: string[]): Promise<Map<string, IasLinkRef>> {
  const ids = Array.from(new Set(findingIds.filter(Boolean)))
  if (ids.length === 0) return new Map<string, IasLinkRef>()
  const rows = await selectInChunks<{ id: string; source_id: string; blotter_case_no: string | null }>(
    ids,
    async (chunk) => {
      const res = await client
        .from('ias_records')
        .select('id, source_id, blotter_case_no')
        .eq('source_type', 'post_inspection_finding')
        .in('source_id', chunk)
      // selectInChunks swallows per-chunk errors, so an RLS-denied read (the
      // intended degrade for a non-admin) and a real outage both yield an
      // empty map. Log so the two are distinguishable in the server logs.
      if (res.error) console.error('post-inspections ias-links chunk failed', { error: res.error })
      return res
    },
  )
  const map = new Map<string, IasLinkRef>()
  for (const r of rows) {
    if (r.source_id && !map.has(r.source_id)) {
      map.set(r.source_id, { id: r.id, blotterCaseNo: r.blotter_case_no ?? '—' })
    }
  }
  return map
}
