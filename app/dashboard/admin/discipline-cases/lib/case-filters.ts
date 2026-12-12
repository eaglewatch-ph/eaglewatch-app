// Pure workbench filter predicates — the single source of truth shared by the
// client CaseExplorer (filters the loaded rows in-browser) and the server-side
// export-loader ("Export current view" replicates the on-screen filtering so the
// download matches what the user is looking at). Keeping the logic here — pure,
// client-safe, unit-tested — stops the two sides from drifting apart.
//
// Mirrors the field-level rules in CaseExplorer exactly:
//   - Deviation rows honour det / source / sup / status / q.
//   - RBTD rows honour det / sup / q only (status + source selects only render
//     on the deviation tab, so the RBTD predicate ignores them).
//   - The 'open' status pseudo-bucket = needs_action OR for_ias_filing, matching
//     the "Open (unactioned)" option + the Needs-action KPI rollup.

import { deriveCaseStatus } from './case-status'
import { isStalled } from '@/lib/dashboard/anomalies/rules/stalled-discipline-predicate'
import type { DeviationCaseRow, RbtdCaseRow } from './types'

export type WorkbenchFilterState = {
  /** Free-text search. */
  q: string
  /** Deviation status filter ('' = All): open | for_ias_filing | needs_action | stalled | actioned | voided. */
  status: string
  /** Deviation source filter ('' = All). */
  source: string
  /** Detachment id filter ('' = All). */
  det: string
  /** "Filed by" filer id filter ('' = All). */
  sup: string
}

/** Case-insensitive substring match over a set of haystack fields. An empty /
 *  whitespace-only query matches everything. */
export function matchesQuery(q: string, hay: Array<string | null>): boolean {
  if (!q.trim()) return true
  const needle = q.trim().toLowerCase()
  return hay.some((h) => h?.toLowerCase().includes(needle))
}

/** Does a deviation row pass the active filters? `today` is the PHT date string
 *  used to derive each row's status (only consulted when a status filter is set). */
export function deviationRowMatches(r: DeviationCaseRow, f: WorkbenchFilterState, today: string): boolean {
  if (f.det && r.detachmentId !== f.det) return false
  if (f.source && r.source !== f.source) return false
  if (f.sup && r.filedById !== f.sup) return false
  if (f.status) {
    if (f.status === 'stalled') {
      // 'stalled' = a non-voided IAS with no action filed > 2 days ago — reuses
      // the dashboard anomaly's predicate so it agrees with the KPI band, the
      // stalled-discipline anomaly, and THRESHOLDS.stalledDisciplineDays.
      if (!(r.kind === 'ias' && !r.voidedAt && isStalled(r.filedAt, r.actionTaken, today))) return false
    } else {
      const k = deriveCaseStatus({ hasIas: r.kind === 'ias', voidedAt: r.voidedAt, actionTaken: r.actionTaken, filedAt: r.filedAt, today }).kind
      const match = f.status === 'open' ? (k === 'needs_action' || k === 'for_ias_filing') : k === f.status
      if (!match) return false
    }
  }
  return matchesQuery(f.q, [r.guardName, r.guardCode, r.blotterCaseNo, r.detachmentName])
}

/** Does an RBTD row pass the active filters? */
export function rbtdRowMatches(r: RbtdCaseRow, f: WorkbenchFilterState): boolean {
  if (f.det && r.detachmentId !== f.det) return false
  if (f.sup && r.submittedById !== f.sup) return false
  return matchesQuery(f.q, [r.guardName, r.guardCode, r.iasBlotter, r.detachmentName])
}

export function filterDeviationRows(rows: DeviationCaseRow[], f: WorkbenchFilterState, today: string): DeviationCaseRow[] {
  return rows.filter((r) => deviationRowMatches(r, f, today))
}

export function filterRbtdRows(rows: RbtdCaseRow[], f: WorkbenchFilterState): RbtdCaseRow[] {
  return rows.filter((r) => rbtdRowMatches(r, f))
}
