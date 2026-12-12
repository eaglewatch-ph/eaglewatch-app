'use server'
// app/dashboard/supervisors-portal/movements-requests/export-actions.ts
//
// On-demand CSV export for the supervisor-portal Movements & Requests page
// (Task 9 binds these to ListExportMenu's `csv.fetchRows`). Independent
// entry point → re-derives auth + scope itself rather than trusting
// anything the client passed in.
//
// Reuses the admin queues' loaders (guard-movement / guard-request
// export-loader.ts) so the CSV column shape / row mapping stays identical
// to the admin exports — only the scope differs.

import { requireSupervisorOrAdmin } from '@/lib/auth'
import { resolveRosterScope, type RosterScopeParams } from '@/lib/supervisors-portal/scope'
import {
  loadAllForExport as loadMovementsForExport,
  type GuardMovementExportRow,
} from '@/app/dashboard/admin/deployment/guard-movement/export-loader'
import {
  loadAllForExport as loadRequestsForExport,
  type GuardRequestExportRow,
} from '@/app/dashboard/admin/deployment/guard-request/export-loader'
import { requireSectionView } from '@/lib/admin-rbac/require'

/**
 * Re-derive the caller's detachment scope server-side. `scopeParams` are the
 * raw det/dets/sup/view/client URL params the client passed — never trusted
 * beyond their param VALUES; resolveRosterScope intersects them with the
 * caller's actual access (requireSupervisorOrAdmin), so a tampered det/dets/
 * sup id can't widen scope beyond what the session actually owns. Returns
 * null when the scope doesn't resolve (bad param) or resolves empty (access
 * intersected down to nothing) — both cases export zero rows rather than
 * falling back to "no filter".
 */
async function resolveScopeOrNull(scopeParams: RosterScopeParams): Promise<string[] | null> {
  const access = await requireSupervisorOrAdmin()
  const view = await requireSectionView('reports-supervisor')
  if (!view.ok) return null
  const scope = resolveRosterScope(scopeParams, access)
  if (!scope.ok || scope.scopeIds.length === 0) return null
  return scope.scopeIds
}

/**
 * Export Movements rows scoped to the caller. `filters` are the UNPREFIXED
 * filter keys `guard-movement/export-loader.ts` mirrors (`det`, `type`,
 * `status` — incl. the portal-only synthetic `'out'` —, `startDate`,
 * `endDate`, `q`) — the Movements & Requests page uses `mv_`-prefixed query
 * params (`mv_q`, `mv_type`, …) for its own table and must strip that prefix
 * before calling this action.
 */
export async function exportPortalMovementRows(
  scopeParams: RosterScopeParams,
  filters: Record<string, string | undefined>,
): Promise<GuardMovementExportRow[]> {
  const scopeIds = await resolveScopeOrNull(scopeParams)
  if (!scopeIds) return []
  return loadMovementsForExport({ searchParams: filters, scopeIds })
}

/**
 * Export Requests rows scoped to the caller. `filters` are the UNPREFIXED
 * filter keys `guard-request/export-loader.ts` mirrors (`det`, `type`,
 * `status`, `startDate`, `endDate`, `q`, `tab`) — the Movements & Requests
 * page uses `rq_`-prefixed query params (`rq_q`, `rq_type`, …) for its own
 * table and must strip that prefix before calling this action.
 */
export async function exportPortalRequestRows(
  scopeParams: RosterScopeParams,
  filters: Record<string, string | undefined>,
): Promise<GuardRequestExportRow[]> {
  const scopeIds = await resolveScopeOrNull(scopeParams)
  if (!scopeIds) return []
  return loadRequestsForExport({ searchParams: filters, scopeIds })
}
