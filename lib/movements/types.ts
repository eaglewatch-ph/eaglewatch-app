// lib/movements/types.ts
//
// Server-safe canonical Row type for guard_movement_reports.
// Imported by GuardMovementSection (re-exported for backwards-compat),
// MovementViewSheet, records/*, tracker/*, new-guards/*, [id]/AdminEditPanel.
// Do not import from any 'use client' module in this file.

import type { TrainingWarningSnapshot } from './training-warning'
import type { RbtdProof } from './rbtd-proof'

/**
 * Shared row shape used by guard movement records, tracker, new-guards,
 * the view sheet, and [id]/AdminEditPanel.
 *
 * @deprecated The queue route now uses the richer `GuardMovementRow` shape
 * from `app/dashboard/admin/deployment/guard-movement/guard-movement-config.tsx`,
 * which extends this with AO-printable columns, cancellation/snapshot
 * columns, attachment counts, and admin badges. Migrate sibling-route
 * consumers to `GuardMovementRow` when their routes move onto the shared
 * queue-page shell. Until then, keep this type in sync with the columns
 * those sibling routes actually read.
 */
export type Row = {
  id: string
  movement_type: string
  guard_id: string
  guard_name: string
  guard_code: string
  guard_position: string
  // Guard photo for the mobile card avatar (mirrors the Queue card). Optional
  // so consumers that don't fetch it aren't forced to populate it; the
  // GuardThumbnail falls back to initials when absent.
  guard_photo_url?: string | null
  // Guard's contact number — surfaced as a tap-to-call link on the tracker
  // card + detail panel so a supervisor chasing an out/overdue guard can call
  // straight from the row. Optional: consumers that don't fetch it (e.g. the
  // main Queue) simply omit it and the Contact line is hidden.
  guard_contact_number?: string | null
  detachment_id: string
  detachment_name: string
  // Tracker-only: the guard's CURRENT detachment (employees.detachment_id), which can differ from the
  // report's detachment_id above. Only the supervisor contact follows it (see supervisor-site.ts).
  current_detachment_id?: string | null
  current_detachment_name?: string | null
  effective_date: string
  expected_return: string | null
  notes: string | null
  reviewer_notes: string | null
  review_status: string
  created_at: string
  supervisor_name: string
  // Raw auth user id of the filer. Lets the UI recognise system-filed rows (lib/movements/system-filed.ts);
  // optional so consumers that don't select it aren't forced to populate it.
  submitted_by?: string | null
  reviewed_at: string | null
  reviewer_name: string | null
  // True when the submitting user holds an admin-tier role on profiles.
  // Surfaces an "Admin" badge next to the submitter name to distinguish
  // admin-direct movements (which bypass the supervisor → admin
  // acknowledge flow) from supervisor-submitted ones. Optional so the
  // tracker / new-guards consumers that don't compute it aren't forced.
  submitted_by_admin?: boolean
  // Same idea for the reviewer (last edit). Optional — older callers may
  // omit and the pill defaults to "Supervisor".
  reviewer_is_admin?: boolean
  // Last-edit audit (independent of review status). Set by
  // updateMovementReport / updateReviewerNotes.
  updated_at?: string | null
  edited_by_name?: string | null
  edited_by_is_admin?: boolean
  // Raw auth user id of the last editor — lets the UI show "System" for system edits.
  edited_by_id?: string | null
  // Set when the row matches an existing row on (guard, type, date,
  // detachment). Auto-flagged at submit time; admin must resolve.
  duplicate_of?: string | null
  // Advisory training-eligibility snapshot stamped by submitMovement on
  // assignment_order filings when the guard had an enforced-training gap.
  // NULL/absent = compliant, or the check was skipped. Never blocks a filing.
  training_warning?: TrainingWarningSnapshot | null
  // The guard's status immediately before this movement was applied (snapshot
  // taken at apply time). On a real `awol_unverified` row it holds the lapsed
  // leave (e.g. `on_sick_leave`) and drives the path-keyed "from <leave>"
  // caption on the tracker. Null on the 6 legacy awol_unverified rows (filed
  // before the snapshot existed) → those show the base chip only.
  prior_status?: string | null
  // Tracker-only enrichments — surface typed-form fields without making
  // the SA click into the detail sheet for every row. Optional so other
  // consumers of Row aren't forced to populate them.
  recalled_replacement_name?: string | null
  attachment_count?: number
  // Count of leave_3rd_day_status rows pointing at this movement (only
  // meaningful for SL/EL/PL/ML — required to verify supervisor follow-up
  // during long leaves). Undefined when the consumer doesn't fetch it.
  third_day_count?: number | null
  // RBTD discipline flags (Phase 6). Optional so older consumers that don't
  // populate these columns aren't forced to include them.
  rbtd_is_discipline_case?: boolean | null
  rbtd_violation_count?: number | null
  // 'back_to_duty' | 'do_not_return' (the screening recommendation).
  rbtd_recommendation?: string | null
  // The Queue's waiting return requests only: the proof files as links (stored refs never leave the server; lib/movements/rbtd-proof.ts).
  rbtd_proof?: RbtdProof | null
  // RBTD Tab 3 fields (Phase 8 admin review). Optional so consumers that
  // don't populate these columns aren't forced to include them.
  rbtd_ias_record_id?: string | null
  rbtd_guard_explanation_url?: string | null
  rbtd_eligible_hazard_pay?: boolean | null
  rbtd_atd_attachment_url?: string | null
  rbtd_return_to_office_at?: string | null
  rbtd_texted_supv?: boolean | null
  rbtd_called_supv?: boolean | null
  rbtd_proof_presented_bool?: boolean | null
  // RBTD revision: "person who received" is free text (replaces the old
  // *_person_id uuid pickers, which remain for historical reference).
  rbtd_texted_person_name?: string | null
  rbtd_called_person_name?: string | null
  rbtd_texted_attachment_url?: string | null
  rbtd_called_attachment_url?: string | null
  rbtd_proof_attachment_url?: string | null
  // Shared leave-screening criteria captured at leave-filing time (SL/EL/Pat/
  // Mat) and carried over to the RBTD form.
  scr_texted_supv?: boolean | null
  scr_texted_at?: string | null
  scr_texted_person?: string | null
  scr_texted_attachment_url?: string | null
  scr_called_supv?: boolean | null
  scr_called_at?: string | null
  scr_called_person?: string | null
  scr_called_attachment_url?: string | null
  scr_proof_presented?: boolean | null
  scr_proof_attachment_url?: string | null
  // Tracker-only: row is in `v_overdue_movements` — the guard's latest
  // acknowledged leave passed its expected_return. Drives the compound
  // "AWOL Unverified – From <leave>" chip in the tracker view.
  is_awol_unverified?: boolean
  // Tracker-only (Overdue · AWOL Unverified bucket): whole days the leave is
  // past its expected_return, computed server-side (PHT). Undefined on every
  // other surface — the "Nd overdue" label renders only when present.
  days_overdue?: number | null
  // Tracker-only (On Leave bucket): whole days until expected_return, computed
  // server-side (PHT). Drives the "Returns in Nd" lookahead badge. Undefined
  // elsewhere — the badge renders only when present.
  days_until_return?: number | null
  // Tracker-only: the home detachment's coverage today (IDOF authorized vs
  // on-duty). Drives the "Short −N / Covered" badge. Undefined elsewhere.
  coverage?: { authorized: number; onDuty: number } | null
  // Out Guards only: the home detachment's LIVE Relievers + MDDBDO figures
  // (lib/demand/relievers.ts). Drives the RelieverCoverageCell under the
  // detachment name. Undefined on New Guards / Records (withRelievers off).
  relievers?: import('@/lib/demand/relievers').PoolFigures | null
  // Main-detachment name when the home detachment is a sub-detachment: the coverage + relievers
  // figures are then the POOL's (admin surfaces only, spec §6.2/§8). null/undefined = not pooled.
  pooledWith?: string | null
  // Tracker-only (Overdue bucket): the most recent "Nudge supervisor" for this
  // movement, for the "Last nudged Xh ago" line. null = never nudged.
  last_nudge?: { at: string; byName: string | null; count?: number } | null
  /** The nudge-history read failed: show "unavailable", never "Not yet nudged". */
  nudge_unavailable?: boolean
  // Tracker-only: the guard request this movement was materialized from, if any
  // (traced via guard_requests.materialized_movement_id). null = direct-filed.
  origin_request?: { id: string; type: string } | null
  // Tracker-only: href to the guard's open AWOL case (deep-links the relevant
  // awol-notices tab via awolCaseHref) + the case's notice sequence (0 = no
  // letters yet) for "· 2nd notice" context. null = no open AWOL case.
  open_awol_case?: { href: string; sequence: number } | null
  // Tracker-only: this row was built from employees.status with NO movement
  // record (status-only informational row). Drives the dashed/"No movement on
  // file" treatment + deep-links instead of movement actions.
  is_status_only?: boolean
  // Tracker-only: latest employees_status_audit.changed_at that landed on the
  // guard's current status (date-only string). Drives the "Out since" chip.
  // Null when the audit predates the trigger (partial coverage → graceful "—").
  out_since?: string | null
  // Tracker-only: the guard's CURRENT employees.status. Bucketing + the status chip follow it
  // (a newer status beats an older report's type); the report type shows as "Latest report: …".
  current_status?: string
  // A filed report still waiting for admin review. On a status-only row it reads "Report waiting for review",
  // not "No record on file"; on a row whose record is a FLAGGED one it is a report filed after the flag.
  pending_report?: { id: string; review_status: string; movement_type: string } | null
  // Out Guards only: the supervisor to call about this guard's detachment (Detachment Commander first,
  // else the first other assigned supervisor). null/undefined = none assigned or unavailable.
  supervisor_contact?: { name: string; position: string | null; phone: string | null; phoneUnavailable?: boolean } | null
  /** The supervisor lookup failed: say so, never "No supervisor assigned". */
  supervisor_contact_unavailable?: boolean
  /** Backfill prefill for status-only rows (tracker page only): best-evidence
   *  effective date + which source supplied it (AWOL case last-duty beats the
   *  status-audit date). Absent on movement-backed rows and on the dashboard
   *  card's lean loads. */
  backfill?: { effectiveDate: string | null; source: 'awol_case' | 'status_audit' | null }
}
