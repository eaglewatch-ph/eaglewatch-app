// lib/doc201/hard-copies-load.ts
//
// Loads the Hard copies pack's sites (lib/doc201/hard-copies-rows.ts) through the copy-status projection. Pass the CALLER's client (the
// projection is SECURITY INVOKER: their RLS decides what they see). The rows are the Overview "Hard copies outstanding" card's own: the
// projection filtered to hard_missing, kept to the card's row predicate (isCardRow: a document on file, not expired, of a guard with a
// detachment), so the pack's numbers are the card's numbers. One statement reads the whole projection (loadCopyStatusList: one consistent snapshot, no page boundary, only the columns the pack reads; #1894, #3381). A failed read THROWS: a pack that silently drops sites is worse than a failed
// download (the routes answer a handled error).

import { loadCopyStatusList } from '@/lib/doc201/copy-status'
import { loadEmployeeTypes } from '@/lib/doc201/employee-types'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { buildHardCopySites, type HardCopySite } from '@/lib/doc201/hard-copies-rows'
import type { Doc201DocSelection } from '@/lib/doc201/doc-selection'
import { isCardRow } from '@/app/dashboard/admin/deployment/expiring-files/overview/hard-copy-card'

/**
 * `detachmentIds` null = every detachment that owes something; one or many = only those (a requested site that owes nothing is still
 * returned, empty, so a selected site never silently vanishes; an id that is not a detachment is not).
 */
export async function loadHardCopySites(
  supabase: any, args: { today: string; detachmentIds: readonly string[] | null; selection: Doc201DocSelection },
): Promise<HardCopySite[]> {
  const wanted = args.detachmentIds ? new Set(args.detachmentIds) : null
  // One site: let the RPC narrow it. Several: read the card's whole projection once and keep the chosen sites (a per-site loop would re-run
  // the projection per site, and an id list this long must never go to the RPC in one request).
  const rows = await loadCopyStatusList(supabase, {
    today: args.today, detachmentId: args.detachmentIds?.length === 1 ? args.detachmentIds[0] : null, filter: 'hard_missing',
  })
  const card = rows.filter((r) => isCardRow(r) && (!wanted || (r.detachment_id != null && wanted.has(r.detachment_id))))
  const employeeTypes = await loadEmployeeTypes(supabase, [...new Set(card.map((r) => r.employee_id))])

  let emptySites: Array<{ id: string; name: string }> = []
  if (wanted) {
    const dets = await fetchAllRows<{ id: string; name: string }>(() => supabase.from('detachments').select('id, name').order('id', { ascending: true }))
    emptySites = dets.filter((d) => wanted.has(d.id))
  }
  return buildHardCopySites({ rows: card, today: args.today, selection: args.selection, employeeTypes, emptySites })
}
