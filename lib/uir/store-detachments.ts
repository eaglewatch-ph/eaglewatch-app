// lib/uir/store-detachments.ts
// The detachments the given stores belong to (stores.detachment_id). A UIR row that carries a detachment is judged by that detachment alone
// (migration 20261219100600, uir_queue_section / uir_shortfall_by_guard / _by_day own-scope rule), so a filtered SA's detachment scope must include the
// detachment of each store the SA is ASSIGNED to, not only the detachments the SA supervises. This is the same store -> detachment fold that
// lib/auth.ts does for access.detachmentIds (stores' detachmentId + detachment_supervisors rows).
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'

/** Distinct, non-null stores.detachment_id of `storeIds`, restricted to `allowed` (the viewer's detachments). Chunked; throws on a failed chunk. */
export async function storeDetachmentIdsWithin(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  storeIds: string[],
  allowed: string[],
): Promise<string[]> {
  if (storeIds.length === 0 || allowed.length === 0) return []
  const rows = await selectAllInChunks<{ detachment_id: string | null }>(storeIds, (chunk) =>
    supabase.from('stores').select('detachment_id').in('id', chunk))
  const ok = new Set(allowed)
  return Array.from(new Set(rows.map((r) => r.detachment_id).filter((d): d is string => !!d && ok.has(d))))
}

/**
 * True when a non-admin viewer who heads at least one client picks THEMSELF in the SA filter. lib/auth.ts already folds the head clients' stores and
 * detachments into the viewer's scope (own ∪ head) and the section resolver filters that scope to the section (including Other Clients, whose clientId is
 * null), so for this pick the filtered scope is the full section-scoped scope, not only the own assignments. For a section with no headed client it equals own.
 */
export function isHeadSelfPick(
  access: { isAdmin: boolean; employeeId: string | null; headClientIds?: string[] },
  pickedSaId: string | undefined,
): boolean {
  return !access.isAdmin && !!pickedSaId && pickedSaId === access.employeeId && !!access.headClientIds?.length
}

/**
 * Every site of the SA picked in the queue's SA filter, across ALL clients: the stores they are assigned to, and their detachments = the ones they supervise
 * (detachment_supervisors, position 'Security Assistant') PLUS the parent detachment of each assigned store (the lib/auth.ts fold). An SA holding a site only
 * through a store assignment has no supervisor row for it, so the supervisor rows alone would drop that site (#2845). Callers intersect the set with the viewer's
 * own and covered sites; this never widens what the viewer may see. Throws on a failed read (callers decide: fail the shortfall, or drop the covered sites).
 */
export async function loadPickedSaSites(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  saId: string,
): Promise<{ storeIds: string[]; detachmentIds: string[] }> {
  const [assigned, supervised] = await Promise.all([
    fetchAllRows<{ store_id: string }>(() => supabase.from('sa_store_assignments').select('store_id').eq('sa_id', saId)),
    fetchAllRows<{ detachment_id: string }>(() => supabase.from('detachment_supervisors').select('detachment_id').eq('position', 'Security Assistant').eq('employee_id', saId)),
  ])
  const storeIds = Array.from(new Set(assigned.map((r) => r.store_id)))
  const parents = storeIds.length === 0 ? [] : await selectAllInChunks<{ detachment_id: string | null }>(storeIds, (chunk) =>
    supabase.from('stores').select('detachment_id').in('id', chunk))
  const detachmentIds = Array.from(new Set([
    ...supervised.map((r) => r.detachment_id),
    ...parents.map((r) => r.detachment_id).filter((d): d is string => !!d),
  ]))
  return { storeIds, detachmentIds }
}
