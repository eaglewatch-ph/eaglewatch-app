// lib/dashboard/closed-stores-active-guards.ts
// Shared reader: active-workforce guards still assigned to a detachment whose
// linked McDo store has been CLOSED (mcdo_stores.closed_at set). Closing a store
// does NOT terminate the detachment, so these guards keep manning a shut site
// until reassigned/offboarded. Surfaced two ways:
//   - admin anomaly → lib/dashboard/anomalies/rules/closed-store-active-guards.ts
//   - SA-home card  → components/sa-home/cards/ClosedStoresActiveGuardsCard.tsx
//
// Two steps (the close flag lives on mcdo_stores, not detachments): closed linked
// stores → their detachment ids → active employees on those detachments (chunked
// .in()). "Active" = NOT one of the 5 terminal statuses (same set the pickers hide).
// `employees` has two FKs to detachments so the disambiguated `!detachment_id`
// embed is required for the name.
import type { SupabaseClient } from '@supabase/supabase-js'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'

export type ClosedStoreGuard = {
  id: string
  full_name: string | null
  guard_code: string | null
  status: string
  detachment_id: string
  detachment_name: string | null
  store_name: string
  store_code: string
  closed_at: string | null
}

/**
 * @param opts.detachmentIds — when provided (and non-empty), restrict to this set
 *   (SA-home scope). An empty array returns [] (no scope = nothing). Omit for the
 *   admin-wide view.
 */
export async function getClosedStoresWithActiveGuards(
  supabase: SupabaseClient,
  opts?: { detachmentIds?: string[] | null },
): Promise<ClosedStoreGuard[]> {
  if (opts && 'detachmentIds' in opts) {
    if (!opts.detachmentIds || opts.detachmentIds.length === 0) return []
  }

  // 1. Closed, linked stores → detachment map (most-recent close per detachment).
  type SRow = { store_code: string; store_name: string; detachment_id: string; closed_at: string | null }
  // Paged: closed stores can pass the 1,000-row cap, and a truncated read would hide guards still posted at them.
  // A failed read throws (fetchAllRows), same as the previous `if (storeErr) throw`.
  const storeRows = await fetchAllRows<SRow>(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    () => (supabase as any)
      .from('mcdo_stores')
      .select('store_code, store_name, detachment_id, closed_at')
      .not('closed_at', 'is', null)
      .not('detachment_id', 'is', null),
  )
  const storeByDet = new Map<string, SRow>()
  for (const s of storeRows) {
    const prev = storeByDet.get(s.detachment_id)
    if (!prev || (s.closed_at ?? '') > (prev.closed_at ?? '')) storeByDet.set(s.detachment_id, s)
  }

  let detIds = [...storeByDet.keys()]
  if (opts?.detachmentIds && opts.detachmentIds.length > 0) {
    const scope = new Set(opts.detachmentIds)
    detIds = detIds.filter((d) => scope.has(d))
  }
  if (detIds.length === 0) return []

  // 2. Active guards on those detachments (chunked; disambiguated det embed).
  const rows = await selectInChunks<{
    id: string; full_name: string | null; guard_code: string | null; status: string
    detachment_id: string; detachments: { name: string | null } | null
  }>(
    detIds,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (chunk) => (supabase as any)
      .from('employees')
      .select('id, full_name, guard_code, status, detachment_id, detachments!detachment_id(name)')
      .in('detachment_id', chunk)
      .not('status', 'in', `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`)
      .order('full_name', { ascending: true }),
  )

  return rows.map((r) => {
    const s = storeByDet.get(r.detachment_id)
    return {
      id: r.id,
      full_name: r.full_name ?? null,
      guard_code: r.guard_code ?? null,
      status: r.status,
      detachment_id: r.detachment_id,
      detachment_name: r.detachments?.name ?? null,
      store_name: s?.store_name ?? '',
      store_code: s?.store_code ?? '',
      closed_at: s?.closed_at ?? null,
    }
  })
}
