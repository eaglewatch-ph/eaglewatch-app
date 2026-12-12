// Plain, serializable row shapes passed from the Server Component page to the
// client CaseExplorer. No functions, no Date objects — strings/numbers only so
// they cross the RSC boundary cleanly.

export type DeviationSource =
  | 'biometric'
  | 'single_post'
  | 'arrival'
  | 'deviation_queue'
  | 'awol'
  | 'manual'

/** Manpower Deviation tab row: an IAS-backed case (parent_movement_id IS NULL)
 *  OR a flagged deviation awaiting an IAS form. */
export type DeviationCaseRow = {
  kind: 'ias' | 'flagged'
  /** ias_records.id (kind='ias') or deviation_actions.id (kind='flagged'). */
  id: string
  /** ias_records.id when an IAS exists (always set for kind='ias'). */
  iasId: string | null
  blotterCaseNo: string | null
  guardId: string | null
  guardName: string
  guardCode: string | null
  guardContactNumber: string | null
  detachmentId: string | null
  detachmentName: string
  deviation: string
  source: DeviationSource
  /** ias filed_at (kind='ias') or deviation submitted_at (kind='flagged'), ISO. */
  filedAt: string | null
  actionTaken: string | null
  voidedAt: string | null
  voidReason: string | null
  // IAS detail for the drawer (null on flagged rows):
  incidentWho: string | null
  incidentWhat: string | null
  incidentWhere: string | null
  incidentWhen: string | null
  incidentWhy: string | null
  timeObserved: string | null
  offense: string | null
  demeritsOffense: number | null
  demeritsTotal6mo: number | null
  commanderSignedAt: string | null
  disciplineOfficerSignedAt: string | null
  guardSignedAt: string | null
  sourceType: string | null
  sourceId: string | null
  // Flagged-deviation detail for the drawer (null on IAS rows):
  deviationCategory: string | null
  deviationReason: string | null
  flaggedByName: string | null
  // Filer identity — profiles.id UUID of whoever submitted/filed the case:
  filedById: string | null
  filedByName: string | null
  // Guard's uploaded written explanation (hard copy). ias_records.guard_explanation_url
  // for kind='ias'; always null for kind='flagged' (no IAS record yet).
  guardExplanationUrl: string | null
}

/** RBTD tab row: a guard_movement_reports row with rbtd_is_discipline_case. */
export type RbtdCaseRow = {
  id: string
  effectiveDate: string
  guardId: string | null
  guardName: string
  guardCode: string | null
  guardContactNumber: string | null
  detachmentId: string | null
  detachmentName: string
  violationCount: number | null
  reviewStatus: string
  iasRecordId: string | null
  iasBlotter: string | null
  iasActionTaken: string | null
  iasVoidedAt: string | null
  // Filer identity — profiles.id UUID of whoever submitted the RBTD movement:
  submittedById: string | null
  submittedByName: string | null
  // Guard's uploaded written explanation (hard copy) — guard_movement_reports.rbtd_guard_explanation_url.
  guardExplanationUrl: string | null
}

export type TopListEntry = {
  id: string
  name: string
  count: number
}

/** A {YYYY-MM, deviation, rbtd} row for the stacked chart. */
export type MonthlyCaseRow = {
  month: string
  monthLabel: string
  deviation: number
  rbtd: number
}

export type DisciplineKpis = {
  needsAction: number
  needsActionStalled: number
  needsActionAwaitingIas: number // 0 in PR1, populated in PR2
  newCasesWindow: number
  newCasesDeviation: number
  newCasesRbtd: number
  newCasesSparkline: Array<number | null>
  actionedWindow: number
  actionedPct: number
  prevWindow: number
  deltaCount: number
  deltaPct: number
}

/** Per-IAS nudge history for the workbench (latest + count + recent ~5).
 *  Plain object, RSC-boundary-safe. `by`=null means the system actor. */
export type NudgeInfo = {
  at: string                                   // latest nudged_at (ISO)
  by: string | null                            // resolved nudger full_name, or null (system)
  count: number
  recent: { at: string; by: string | null }[]  // ~5 newest, newest first
}

/** Per-guard experience entry (v_guard_experience_days). `hasStart=false` means
 *  the guard has no usable start date — render "unknown", NOT "0.0 yrs" (matches
 *  the employees-list convention; a start-unknown guard is not the same as a
 *  brand-new one). */
export type GuardExperienceInfo = {
  years: number
  hasStart: boolean
}
