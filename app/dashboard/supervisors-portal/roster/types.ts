import type { ArrivalStatus } from '@/lib/deployment-soundoff/arrival-status'
import type { Doc201ChipCounts, Doc201DocKey } from '@/lib/doc201/expiry'

export type GuardRow = {
  id: string
  fullName: string
  guardCode: string | null
  position: string | null
  roleLabel: string | null
  status: string
  /**
   * Effective status override. When the guard's stored `status` is a
   * leave-type movement that has gone past its `expected_return` (per the
   * `v_overdue_movements` view), this is set to `'awol_unverified'` so
   * the roster surfaces them as "AWOL Unverified – From Sick Leave" etc.
   * Null when the stored status is current — most rows.
   */
  effectiveStatus: string | null
  /**
   * The original leave movement_type when `effectiveStatus = 'awol_unverified'`.
   * Drives the "From X" suffix on the status pill. Always null for rows
   * whose effectiveStatus is null.
   */
  effectiveSourceLeaveType: string | null
  derivedStatus: 'on_leave' | 'day_off' | 'present' | 'absent' | 'active'
  leaveType: string | null
  leaveStart: string | null
  leaveEnd: string | null
  latest3rdDayStatus: string | null
  latest3rdDayDate: string | null
  latestBackToDutyStatus: string | null
  contactNumber: string | null
  contactNumbers: string[]
  city: string | null
  residence: string | null
  height: string | null
  age: number | null
  education: string | null
  startDate: string | null
  endDate: string | null
  reason: string | null
  remarks: string | null
  /** When `remarks` was last edited (employees.remarks_updated_at). Drives the
   *  "edited …" caption + tooltip on the roster Remarks cell. Null = never. */
  remarksUpdatedAt: string | null
  detachmentId: string
  detachmentName: string | null
  hasFlaggedMovement?: boolean
  /**
   * Safety net for status-vs-movement drift. Set when the guard is counted
   * On Duty but their latest acknowledged status-affecting movement is an
   * active OUT type (leave / suspension / under-investigation) that covers
   * today — i.e. the employees.status flip silently failed (the class of bug
   * the dropped enforce_admin_movement_acked trigger caused). Carries the OUT
   * `movementType` for the warning chip label. Null/absent = consistent.
   */
  leaveStatusMismatch?: { movementType: string } | null
  /**
   * For borrowed-in guards (status='borrowed') at the borrowing detachment:
   * the name of the home detachment they were borrowed FROM. Populated from
   * the active loan's prior_detachment_id. Null for all other guards.
   * Mutually exclusive with borrowedOutToName.
   */
  borrowedFromName?: string | null
  /**
   * For borrowed-OUT guards shown on their HOME detachment's roster: the name
   * of the borrowing detachment they're currently lent TO. These are synthetic
   * rows injected by page.tsx from the active loan (prior_detachment_id = the
   * home detachment, returned_at IS NULL) — needed because on confirm the
   * guard's detachment_id moves to the borrowing detachment, so they drop off
   * the home detachment's own employees query. Mutually exclusive with
   * borrowedFromName. Null for all other guards.
   */
  borrowedOutToName?: string | null
  /**
   * Arrival Sound-off obligation for this guard (PR5b). Present ONLY when the
   * kill-switch is on AND the guard has an open/derived arrival obligation in
   * an enabled detachment. Plain data (no functions) so it crosses the
   * server→client boundary cleanly. Null/absent → no arrival pill, no action.
   */
  arrival?: {
    movementId: string
    status: ArrivalStatus
  } | null
  /**
   * 201-file expiry chip counts (PR2). Populated by one batched
   * employee_document_records lookup in page.tsx — plain data across the
   * server→client boundary. Null/absent = no expired AND no expiring docs
   * (chip renders nothing).
   */
  doc201?: Doc201ChipCounts | null
  /** On-duty licence flag (licence_posting_flags): set only for a posted, in-scope guard whose security licence is expired, missing or has
   *  a renewal awaiting check. Plain data (state string + date key) so it crosses the server→client boundary. Absent = nothing to show. */
  licence?: { state: 'expired' | 'missing' | 'pending_renewal'; date: string | null } | null
  /**
   * Expired 201-file documents for the guard — drives the "Expired 201 Files"
   * collapsible after Service Record. Labels are pre-formatted server-side in
   * page.tsx (doc short label, "Mon D, YYYY" expiry, whole days overdue, plus
   * the humanized `overdueLabel`) so the client render is hydration-stable
   * plain data. Empty = no expired docs (terminal-status guards are never
   * populated — same exclusion as `doc201`).
   *
   * `daysOverdue` stays on the row (drives the count sort + the darker-red
   * tone for year-plus lapses); `overdueLabel` is what's rendered.
   *
   * Identified by doc `key`, not by display label — consumers format via
   * DOC201_GRID_SHORT_LABELS, same as `doc201Ok`/`doc201Missing`/
   * `doc201Pending`. The date-derived labels stay pre-formatted server-side
   * (hydration stability); the doc name is a static map lookup with no such
   * risk, so shipping it would only re-create an identity-by-text coupling.
   */
  doc201Expired: { key: Doc201DocKey; expiryLabel: string; daysOverdue: number; overdueLabel: string }[]
  /**
   * 201-file documents expiring within the next 30 days (not yet lapsed) —
   * the amber lines beneath the red expired ones in the same column / card
   * section. Same records fetch as `doc201Expired`, same key-not-label
   * identity, same server-side date pre-formatting, sorted soonest-first.
   * Empty = nothing expiring soon.
   */
  doc201Expiring: { key: Doc201DocKey; expiryLabel: string; daysLeft: number; dueLabel: string }[]
  /**
   * Docs that are neither lapsed nor inside the 30-day window — RAW dates and
   * doc keys only (no pre-formatted labels), because they render only when the
   * user opens the 201 docs popover. Keeps the roster payload small.
   *
   * Excludes doc types with a pending renewal submission — those get their
   * own grey line (`doc201Pending`) instead of being double-reported here as
   * a plain "ok" date.
   */
  doc201Ok: { key: Doc201DocKey; expiry: string }[]
  /**
   * Document types with no record on file at all. Populated only for guards
   * that actually have a gap (~304 of 2,002 active guards), so the common
   * complete-file case ships nothing. Lets the popover distinguish "all fine"
   * from "nothing on file" — indistinguishable on the roster today.
   *
   * Derived from ALL records (not just the chase set) — a doc type with a
   * pending renewal is genuinely on file, so it must never appear here.
   */
  doc201Missing: Doc201DocKey[]
  /**
   * Whole days until this guard's next NOT-YET-LAPSED 201 doc expires, across
   * all doc types (not just the 30-day window). Null = nothing upcoming.
   * Drives the soonest-expiry sort mode; guards with null sort last.
   *
   * Derived from the chase set (excludes pending-renewal docs) — a doc
   * already submitted for renewal shouldn't drive the pre-emptive chase sort.
   */
  doc201SoonestDays: number | null
  /**
   * Doc types with a supervisor-submitted renewal awaiting admin review.
   * Excluded from `doc201`/`doc201Expired`/`doc201Expiring`/`doc201Ok` (not
   * chased, not shown as a plain ok date) and from `doc201Missing` (the doc
   * IS on file) — surfaced here so the info isn't silently invisible.
   *
   * Doc KEYS, not pre-formatted text: both consumers need the key (the
   * popover slots it into the canonical doc list, the roster renders a grey
   * line), and shipping a display string forced the popover to parse the
   * label back out of it. Callers format via DOC201_GRID_SHORT_LABELS.
   * Canonically ordered and deduped by `buildDoc201Slots`.
   */
  doc201Pending: Doc201DocKey[]
  /** AWOL notice sequence (1–4) to show "(Nth)" suffix on the awol_notice_sent pill. */
  awol_notice_sequence?: number | null
  // ── Service Record fields (PR1) ─────────────────────────────────────────
  /** "Jan 5, 2020" from the guard's employment start_date. Null when missing. */
  hireDateLabel: string | null
  /** "Jan 5, 2020 · 6y 5m" (EW hire date + tenure). Null when missing. */
  ewTenureLabel: string | null
  /** "Jan 5, 2020" from the latest arrival movement into the current detachment
   *  (or hire date when no arrival exists). Null when neither is available. */
  detachmentSinceLabel: string | null
  /** "6y 5m" tenure in current detachment (from detachmentSinceLabel). Null when missing. */
  detachmentTenureLabel: string | null
  /** True when detachmentSinceLabel is estimated from hire date (no exact arrival movement). */
  detachmentTenureEstimated: boolean
  // ── Service Record fields (PR3) ─────────────────────────────────────────
  /** Count of offenses (kind='offense') for this guard. */
  offenseCount: number
  /** Top-N offense entries (label = deviation, dateLabel from date_reported), desc order. */
  offenses: { label: string; dateLabel: string | null }[]
  /** Count of warnings (kind='warning') for this guard. */
  warningCount: number
  /**
   * "Out since" date (PHT YYYY-MM-DD) — the latest employees_status_audit change
   * that landed on the guard's CURRENT status. Drives the "Out since · Nd"
   * indicator on Out-Guards rows, most useful for status-only out guards
   * (e.g. awol_notice_sent) that have no movement record and therefore no
   * Period to show. Null when the audit predates the trigger (graceful "—").
   */
  outSince?: string | null
}
