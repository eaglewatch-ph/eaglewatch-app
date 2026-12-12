// lib/inspections/rpc-scope.ts
//
// The viewer / page scope of the SP inspection list pages, as the p_* arguments of the database reads they share (today:
// sp_inspection_monthly_scores). The functions are SECURITY INVOKER, so RLS applies through the caller; the scope is the same filters
// the page's own records query uses, so a viewer never sees a figure derived from rows the list would not have shown them.

/** Which per-client inspection table a call reads (McDonald's sa_inspections_sp / Planet Sports sa_inspections_planet_sports_sp). */
export type SpInspectionClient = 'mcdo' | 'planet_sports'

/** The same filters the list page applies to its `records` query. All optional (omitted = no narrowing). */
export type LastInspectedScope = {
  /** Non-elevated viewers: only their own submissions. */
  submittedBy?: string
  saId?: string
  /** Narrow to one store (the page's store_id filter). */
  storeId?: string
  /** Page window bounds on the VISIT instant (inspected_at; already validated ISO strings), not on filing time. */
  from?: string | null
  to?: string | null
}

/** The scope as the RPC's p_* arguments (null = not narrowed). */
export function scopeToRpcArgs(scope: LastInspectedScope = {}) {
  return {
    p_submitted_by: scope.submittedBy ?? null,
    p_sa_id: scope.saId ?? null,
    p_store_id: scope.storeId ?? null,
    p_from: scope.from ?? null,
    p_to: scope.to ?? null,
  }
}
