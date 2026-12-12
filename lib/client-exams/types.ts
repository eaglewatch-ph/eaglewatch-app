// Shared types for the client exam summary (GADC / McDonald's v1).
//
// These cross the Server→Client component boundary, so every field is plain
// serializable data — no functions, no Dates (CLAUDE.md RSC serialization rule).

export type ExamKind = 'score' | 'text'

/** One column of the client's own exam sheet, from `client_exam_defs`. */
export interface ClientExamDef {
  examKey: string
  label: string
  shortLabel: string
  kind: ExamKind
  maxScore: number | null
  passScore: number | null
  position: number
  /** The in-app training exam this column mirrors (null = no app counterpart). */
  trainingExamId: string | null
  /** Items drawn per in-app attempt — the denominator of the raw n/N display. */
  appQuestionCount: number | null
  /** In-app pass threshold, percent. */
  appPassPct: number | null
}

/** The SA-typed cell for one guard × one column. */
export interface ClientExamCell {
  score: number | null
  note: string | null
  encodedByName: string | null
  /** ISO instant; formatted PHT at render time. */
  encodedAt: string | null
}

/** The in-app (EWI App) side of a cell. */
export type AppExamCell =
  /** Best attempt inside the selected quarter. */
  | {
      state: 'taken'
      scorePct: number
      passed: boolean
      correct: number
      total: number
      submittedAt: string
      /** Attempts inside the quarter, so the UI can say "best of 3". */
      attempts: number
    }
  /** Not taken this quarter, but passed/attempted in an earlier one. */
  | { state: 'prior'; periodKey: string; scorePct: number; passed: boolean }
  /** Has an app account, no attempt at this exam ever. */
  | { state: 'not_taken' }
  /** No linked auth user — cannot have taken anything. */
  | { state: 'no_account' }
  /** The column has no in-app counterpart (RGM feedback). */
  | { state: 'no_app_exam' }

/**
 * One store behind the Store cell. `id` is null only for the "— unassigned —"
 * placeholder, which has no detachment to link to.
 */
export interface ExamStoreRef {
  id: string | null
  name: string
}

export type GuardExamStatus = 'regular' | 'reliever'

/** How the Regular / Fixed Reliever call was made — surfaced in a tooltip. */
export type GuardStatusSource = 'position' | 'duty' | 'default'

export interface ExamGuardRow {
  employeeId: string
  guardCode: string | null
  fullName: string
  /** Assigned detachment (the masterlist posting). */
  detachmentId: string | null
  detachmentName: string | null
  /** Mans this client's posts while assigned to another detachment. */
  borrowedIn: boolean
  /** "Eastwood" for a regular, "Eastwood / Blueridge" for a fixed reliever. */
  storeLabel: string
  /**
   * The stores `storeLabel` names, same order — so the cell can deep-link each
   * one. Joining their names with " / " reproduces `storeLabel` exactly.
   */
  storeRefs: ExamStoreRef[]
  /** Distinct stores actually worked this quarter, most days first. */
  coveredStoreNames: string[]
  status: GuardExamStatus
  statusSource: GuardStatusSource
  /**
   * Raw `employees.status`, carried so the row can badge a guard who is not
   * plainly at post (leave / discipline / an AWOL guard held on by an encoded
   * score). Render via `employmentChipLabel` — most rows map to null.
   */
  employmentStatus: string | null
  supervisorId: string | null
  supervisorName: string
  hasAppAccount: boolean
  /** Keyed by `examKey`. */
  gadc: Record<string, ClientExamCell>
  /** Keyed by `examKey`. */
  app: Record<string, AppExamCell>
  /** Whether the viewer may edit this row's cells (scope + period lock). */
  editable: boolean
}

export interface ExamSupervisorGroup {
  supervisorId: string | null
  supervisorName: string
  rows: ExamGuardRow[]
  /** Stores represented by the guards listed here. */
  storeCount: number
  /** Stores this supervisor is assigned on the masterlist (null = unknown). */
  supervisedStoreCount: number | null
  encodedComplete: number
  appTaken: number
}

export interface ExamSummaryStats {
  guards: number
  /** Guards with every score column encoded. */
  encodedComplete: number
  /** Mean percent across all encoded score cells. */
  gadcAvgPct: number | null
  /** Share of encoded score cells at or above the pass mark. */
  gadcPassRate: number | null
  gadcEncodedCells: number
  /** Guards with at least one in-app attempt inside the quarter. */
  appTakenGuards: number
  appAvgPct: number | null
  appPassRate: number | null
  /** Guards with at least one column whose two scores disagree by ≥ the gap threshold. */
  gapGuards: number
  /** Guards with no linked app account at all. */
  noAccountGuards: number
}

export type ExamRowFilter =
  | 'all'
  | 'missing_gadc'
  | 'not_taken_app'
  | 'gap'
  | 'failed_either'
  | 'no_account'

export interface ExamSummaryPayload {
  periodKey: string
  periodLabel: string
  /** Open quarters, oldest → newest — the tabs to render. */
  quarterKeys: string[]
  /**
   * A well-formed quarter that was asked for but is closed, so the page can
   * explain the swap instead of silently showing a different period. Null when
   * the requested quarter was open (or nothing was requested).
   */
  closedRequest: string | null
  closedRequestLabel: string | null
  /** Viewer may open/close quarters (admin tier + write on `reports-sa`). */
  canManagePeriods: boolean
  /** Quarters offered in the manage-quarters panel; empty unless manageable. */
  manageableQuarters: string[]
  defs: ClientExamDef[]
  groups: ExamSupervisorGroup[]
  stats: ExamSummaryStats
  supervisors: { id: string | null; name: string }[]
  /**
   * Stores each SA is assigned on the masterlist, keyed by supervisor id. The
   * client re-groups rows as filters change, so it needs this to keep the
   * "18 of 20 stores" denominator.
   */
  supervisedStoreCounts: Record<string, number>
  /** URL-backed SA filter: a supervisor id, `__unassigned__`, or `all`. */
  saFilter: string
  /**
   * URL-backed row filter (`?filter=`), already validated — an unknown value
   * comes back as `all` rather than filtering the grid down to nothing.
   */
  rowFilter: ExamRowFilter
  /** Viewer context. */
  isAdmin: boolean
  canEdit: boolean
  scopedStoreCount: number
  totalStoreCount: number
  /** Set when a non-admin viewer has no assigned stores at all. */
  emptyScope: boolean
}
