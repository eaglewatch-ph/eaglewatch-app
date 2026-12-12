// app/dashboard/admin/manhour/manpower-deviation/_shared/status.ts
//
// Shared status taxonomy + transition matrix across all 3 deviation streams
// (Extensions, Undertime, Unmanned). Imported by extension-config.tsx,
// undertime-config.tsx, unmanned-config.tsx.

import type { StatusTaxonomyEntry } from '@/components/admin/queue-page/types'

export type DeviationStatus = 'pending' | 'approved' | 'denied' | 'audited_approved' | 'voided'

export const DEVIATION_STATUS_TAXONOMY: StatusTaxonomyEntry[] = [
  { id: 'pending',          label: 'Pending',            tone: 'pending' },
  { id: 'approved',         label: 'Approved',           tone: 'approved',  defaultCollapsed: true },
  { id: 'denied',           label: 'Denied',             tone: 'cancelled', defaultCollapsed: true },
  { id: 'audited_approved', label: 'Audited & Approved', tone: 'info',      defaultCollapsed: true },
  // System-withdrawn: no human judged these. Nothing transitions INTO 'voided'
  // from the UI — only a repair migration writes it (see the D3 baseline
  // correction in docs/runbooks/extension-signals.md). Kept separate from
  // 'denied' so the Denied tab keeps meaning "a reviewer rejected this".
  { id: 'voided',           label: 'Voided',             tone: 'cancelled', defaultCollapsed: true },
]

/** The status list every stream pages over. Derived from the taxonomy so a new
 *  status cannot be added to one and missed by the other — this was three
 *  hand-maintained copies in page.tsx. */
export const DEVIATION_STATUSES: DeviationStatus[] =
  DEVIATION_STATUS_TAXONOMY.map((t) => t.id as DeviationStatus)

/** Row-pill labels. StatusPill falls back to the label of its *tone*, and two
 *  statuses share the 'cancelled' tone — so without this both 'denied' and
 *  'voided' rows would read "Cancelled" and a reviewer could not tell a human
 *  rejection from a system withdrawal in the list. */
export const DEVIATION_STATUS_LABELS: Record<DeviationStatus, string> =
  Object.fromEntries(
    DEVIATION_STATUS_TAXONOMY.map((t) => [t.id, t.label]),
  ) as Record<DeviationStatus, string>

export const DEVIATION_ALLOWED_TRANSITIONS: Record<DeviationStatus, DeviationStatus[]> = {
  pending:          ['approved', 'denied'],
  approved:         [],
  denied:           ['audited_approved'],
  audited_approved: [],
  voided:           [],
}

/** Stable id for the client-side "Drifting" type pill. Used in buildX…FilterConfig
 *  and in ManpowerDeviationShellClient to filter rows. Exported here so a rename
 *  is caught at compile time rather than silently breaking the filter. */
export const DRIFT_PILL_ID = 'drifting'

// Reason rules:
// - 'denied' (initial deny): reason required at the per-row form level
// - 'audited_approved' (override): audit reason required in AuditApproveDialog
// - 'approved' (initial approve): reason is optional (reviewer's discretion)
export const DEVIATION_TRANSITIONS_REQUIRING_REASON     = new Set<string>(['denied', 'audited_approved'])
export const DEVIATION_TRANSITIONS_WITH_OPTIONAL_REASON = new Set<string>(['approved'])
