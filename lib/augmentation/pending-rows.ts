// lib/augmentation/pending-rows.ts
//
// "Ghost row" loader for pending (not-yet-approved) augmentation_reports.
// A pending report has NO idof_entries ledger row yet — the row only
// materializes on approval (see approve_augmentation_report in
// supabase/migrations/20260717170100_augmentation_rpcs.sql). This loader
// surfaces pending reports as read-only, visually-distinct rows so an admin
// can see "an augmentation is awaiting approval here" — the result MUST
// NEVER be folded into any headcount / authorized-total calculation.

export type PendingAugmentationGhostRow = {
  id: string
  detachmentId: string
  detachmentName: string | null
  reportDate: string
  endDate: string | null
  shift: 'day' | 'night'
  guardsCount: number
  augmentingGuardName: string | null
  reportKind: 'augmentation' | 'temporary_reduction'
  reason: string
  /** Tenant (20260925100000) — optional; this becomes the ledger line's
   *  post_assignment on approval (see approve_augmentation_report). */
  tenantName: string | null
}

// Minimal shape any Supabase client (admin or scoped) satisfies.
type GhostRowsQueryable = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  from: (table: string) => any
}

/**
 * Load pending augmentation_reports for a detachment (or set of
 * detachments), select-scoped to only the fields the ghost-row UI renders.
 * Cheap by design — capped by `limit`, ordered soonest-first.
 */
export async function loadPendingAugmentationGhostRows(
  supabase: GhostRowsQueryable,
  opts: { detachmentId?: string; detachmentIds?: string[]; limit?: number } = {},
): Promise<PendingAugmentationGhostRow[]> {
  let query = supabase
    .from('augmentation_reports')
    .select(
      'id, detachment_id, report_date, end_date, shift, guards_count, report_kind, reason, tenant_name, ' +
      'augmenting_guard:employees!augmenting_guard_id(full_name), ' +
      'detachment:detachments!detachment_id(name)',
    )
    .eq('review_status', 'pending')
    .order('report_date', { ascending: true })
    .limit(opts.limit ?? 50)

  if (opts.detachmentId) query = query.eq('detachment_id', opts.detachmentId)
  // wide-scope-ok: an optional caller-supplied filter subset, not a client-wide scope
  else if (opts.detachmentIds?.length) query = query.in('detachment_id', opts.detachmentIds)

  const { data, error } = await query
  if (error) throw new Error(`loadPendingAugmentationGhostRows: ${error.message}`)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return ((data ?? []) as any[]).map((r) => ({
    id: r.id,
    detachmentId: r.detachment_id,
    detachmentName: r.detachment?.name ?? null,
    reportDate: r.report_date,
    endDate: r.end_date,
    shift: r.shift,
    guardsCount: r.guards_count,
    augmentingGuardName: r.augmenting_guard?.full_name ?? null,
    reportKind: r.report_kind,
    reason: r.reason,
    tenantName: r.tenant_name ?? null,
  }))
}
