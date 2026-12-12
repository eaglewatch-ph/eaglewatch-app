// Shared reader: active-workforce employees whose assigned detachment has been
// terminated. They keep filing sound-offs that vanish from the DMC grid as
// "unmatched" (the terminated store no longer renders) until an admin reassigns
// them. Surfaced two ways:
//   - admin anomaly  → lib/dashboard/anomalies/rules/guards-terminated-detachment.ts
//   - SA-home card    → components/sa-home/cards/GuardsOnTerminatedDetachmentsCard.tsx
//
// "Active" here = NOT one of the 5 truly-terminal statuses (the same set the
// operational pickers hide). A guard who already resigned/was dismissed off a
// terminated detachment is correctly ignored — only people still on the books
// need reassignment.
//
// The query uses the disambiguated, INNER-joined detachments embed
// (`detachments!detachment_id!inner`) so the terminated filter runs server-side
// — no client-side list of terminated-detachment ids (which could exceed the
// PostgREST URL length). `employees` has two FKs to `detachments`
// (detachment_id + home_detachment_id) so the `!detachment_id` hint is required.
import type { SupabaseClient } from '@supabase/supabase-js'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

export type GuardOnTerminatedDetachment = {
  id: string
  full_name: string | null
  guard_code: string | null
  status: string
  detachment_id: string
  detachment_name: string | null
}

/**
 * @param opts.detachmentIds — when provided (and non-empty), restrict to this
 *   set (used by the SA-home card to scope to the SA's own detachments). An
 *   empty array returns `[]` (no scope = nothing to show). Omit for the
 *   admin-wide view.
 */
export async function getGuardsOnTerminatedDetachments(
  supabase: SupabaseClient,
  opts?: { detachmentIds?: string[] | null },
): Promise<GuardOnTerminatedDetachment[]> {
  // Scoped caller passed an explicit (possibly empty) set → empty means nothing.
  if (opts && 'detachmentIds' in opts) {
    if (!opts.detachmentIds || opts.detachmentIds.length === 0) return []
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const base = () => (supabase as any)
    .from('employees')
    .select('id, full_name, guard_code, status, detachment_id, detachments!detachment_id!inner(name, status)')
    .eq('detachments.status', 'terminated')
    .not('status', 'in', `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`)
    .order('full_name', { ascending: true })

  let data: unknown[] | null
  if (opts?.detachmentIds && opts.detachmentIds.length > 0) {
    // The SA-home card passes ctx.detachmentIds, which for a head SA is a whole client (McDonald's = 223):
    // chunk the filter and page each chunk (selectAllInChunks throws on a failed chunk), then restore the
    // full_name order across chunks.
    const rows = await selectAllInChunks<{ full_name: string | null }>(
      opts.detachmentIds,
      (chunk) => base().in('detachment_id', chunk),
    )
    data = rows.sort((a, b) => (a.full_name ?? '').localeCompare(b.full_name ?? ''))
  } else {
    const res = await base().limit(1000)
    if (res.error) throw res.error
    data = res.data
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return ((data ?? []) as any[]).map((r) => ({
    id: r.id as string,
    full_name: (r.full_name ?? null) as string | null,
    guard_code: (r.guard_code ?? null) as string | null,
    status: r.status as string,
    detachment_id: r.detachment_id as string,
    detachment_name: (r.detachments?.name ?? null) as string | null,
  }))
}
