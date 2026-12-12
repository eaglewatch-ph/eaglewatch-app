'use client'

// components/movements/MovementDetailsBody.tsx
//
// Extracted body of MovementViewSheet so the same content can be rendered
// inline by MovementExpandedPanel (the QueuePageShell `expandedContent` hook)
// without duplicating the field layout + lazy-fetch logic.
//
// The Sheet shell vs the inline-expansion shell differ only in chrome:
//   - MovementViewSheet wraps this body in Sheet + SheetTrigger + SheetHeader
//   - MovementExpandedPanel wraps it in a plain bordered div
//
// Renders unconditionally when mounted. TypedDetails fires its fetch on mount;
// both surfaces conditionally mount this component (Sheet on open, panel on
// row expansion) so there's no unnecessary network on the queue page itself.

import { createContext, useContext, useEffect, useState } from 'react'
import Link from 'next/link'
import type { Row } from '@/app/dashboard/admin/deployment/guard-movement/GuardMovementSection'
import { fmtDate, isPrintableRow } from '@/lib/movements/format'
import { isAutoFiledResignation, isSystemFiledImportReturn } from '@/lib/movements/system-filed'
import { storedAttachmentHref } from '@/lib/movements/attachment-ref'
import { EXIT_SUB_REASON_MOVEMENT_TYPES, exitSubReasonLabel } from '@/lib/movements/labels'
import { trainingWarningSummary } from '@/lib/movements/training-warning'
import { RolePill } from '@/components/movements/RolePill'
import MovementChip from '@/components/movements/MovementChip'
import SystemFiledBadge from '@/components/movements/SystemFiledBadge'
import { createClient } from '@/lib/supabase/client'
import { todayPHT } from '@/lib/datetime/pht'
import MovementStatusActions from '@/components/movements/MovementStatusActions'
import DisciplineCasePill from '@/components/movements/DisciplineCasePill'
import { PhoneNumber } from '@/components/PhoneNumber'
import { statusPill } from '@/components/admin/queue-page/tokens'
import TrainingEligibilityWarning from '@/components/training/TrainingEligibilityWarning'
import { TAP_MD } from '@/lib/ui/tap-target'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

/** Opt-in 12 px floor for the Guard Movement phone card's Details (see `largeText`); default off. */
const LargeTextContext = createContext(false)

function Field({ label, value }: { label: string; value: React.ReactNode }) {
  const large = useContext(LargeTextContext)
  // Treat empty strings + null + undefined uniformly as missing data so the
  // read-only view always shows a placeholder rather than a blank gap.
  const isEmpty = value === null || value === undefined || value === ''
  return (
    <div>
      <p className={`${large ? 'text-xs' : 'text-[11px]'} font-medium text-gray-500 uppercase tracking-wider`}>{label}</p>
      <div className="text-sm text-gray-900 mt-0.5">{isEmpty ? <span className="text-gray-400">—</span> : value}</div>
    </div>
  )
}

function SectionHeader({ children }: { children: React.ReactNode }) {
  return (
    <h4 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mt-4 mb-2 border-t border-gray-100 pt-3">
      {children}
    </h4>
  )
}

/** Renders a "View attachment" link when there is a viewing href (storedAttachmentHref: null for an empty column), else null so the
 *  parent Field shows the placeholder. The stored value is never an href: /api/movements/attachment authorises and signs it. */
function Attachment({ href }: { href: string | null | undefined }) {
  if (!href) return null
  return (
    // Shared across ~15 call sites with TWO different parents: 14 pass it
    // straight into Field's plain (non-flex) value div, and one (Hazard Pay's
    // ATD attachment) sits inside an `inline-flex` row alongside other text.
    // That is the case the per-site anchor rule cannot answer, so it was
    // measured (e2e/tap-targets/movements-requests-probe.mjs): the full triple
    // is the only spelling correct in BOTH — 44px on a phone either way, and
    // byte-identical to pristine at 1024 in both parents.
    // 🚨 A bare `block` is NOT the safe uniform answer here, even though it is
    // the identity for the one flex-child parent: on the 14 plain parents it
    // turns an inline box into a block one and moves DESKTOP 16.49 -> 20px,
    // which `md:min-h-0` cannot revert because `block` is not breakpointed.
    // That is #1023's finding, and it is exactly what `md:inline` exists for.
    <a href={href} target="_blank" rel="noopener noreferrer" className={`text-blue-600 hover:underline ${TAP_MD} inline-flex items-center md:inline`}>
      View attachment
    </a>
  )
}

function YesNo(v: boolean | null | undefined): React.ReactNode {
  return v == null ? null : v ? 'Yes' : 'No'
}

/** Read-only view of the four policy-screening criteria. Used by the leave
 *  detail sections (scr_* columns) and the RBTD detail section (rbtd_*). */
function ScreeningCriteriaFields({
  textedSupv, textedAt, textedPerson, textedHref,
  calledSupv, calledAt, calledPerson, calledHref,
  proofPresented, proofHref,
  showThirdDay, thirdDayCount,
}: {
  textedSupv?: boolean | null
  textedAt?: string | null
  textedPerson?: string | null
  textedHref?: string | null
  calledSupv?: boolean | null
  calledAt?: string | null
  calledPerson?: string | null
  calledHref?: string | null
  proofPresented?: boolean | null
  proofHref?: string | null
  showThirdDay: boolean
  thirdDayCount?: number | null
}) {
  return (
    <>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Criterion 1 — Texted Supervisor" value={YesNo(textedSupv)} />
        <Field label="Time Texted" value={textedAt ? formatPhtDateTime(textedAt, 'medium') : null} />
        <Field label="Texted — Person who received" value={textedPerson} />
        <Field label="Texted — Attachment" value={<Attachment href={textedHref} />} />
        <Field label="Criterion 2 — Called Supervisor" value={YesNo(calledSupv)} />
        <Field label="Time Called" value={calledAt ? formatPhtDateTime(calledAt, 'medium') : null} />
        <Field label="Called — Person who received" value={calledPerson} />
        <Field label="Called — Attachment" value={<Attachment href={calledHref} />} />
      </div>
      {showThirdDay && (
        <Field
          label="Criterion 3 — No. of 3rd-Day Updates"
          value={thirdDayCount == null ? null : (
            <span className={thirdDayCount === 0 ? 'text-red-700 font-semibold' : ''}>
              {thirdDayCount}{thirdDayCount === 0 && ' ⚠'}
            </span>
          )}
        />
      )}
      <div className="grid grid-cols-2 gap-3">
        <Field label={`Criterion ${showThirdDay ? 4 : 3} — Proof Presented`} value={YesNo(proofPresented)} />
        <Field label="Proof — Attachment" value={<Attachment href={proofHref} />} />
      </div>
    </>
  )
}

// Movement types that carry a Recalled Guard / Extended (Outgoing) section
// in the form (regardless of whether the supervisor actually filled in those
// sub-sections — the View Sheet now always shows the headers so admins can
// confirm at a glance whether a recall happened).
const RECALLED_FORM_TYPES = new Set([
  'on_sick_leave',
  'on_emergency_leave',
  'on_vacation_leave',
  'on_paternity_leave',
  'on_maternity_leave',
  'on_201_completion_leave',
  'on_training_leave',
  'on_educational_leave',
  'under_investigation',
  'on_duty_borrowed',
])

type Props = {
  row: Row
  /**
   * Whether to show the inline "Header" (movement chip + status pill +
   * guard name link + position/detachment subline). Sheet renders its own
   * via SheetHeader so the Sheet shell passes `showHeader={false}`. Inline
   * panel renders the header itself so it passes `showHeader={true}`.
   */
  showHeader: boolean
  /**
   * `compact=true` omits fields the row above already shows (Position,
   * Start/End dates) — used by the inline expansion panel where the row /
   * card has already surfaced this info. The Sheet keeps `compact=false`
   * because it's a deeper standalone detail surface accessible via the
   * View → trigger.
   */
  compact?: boolean
  /**
   * When `false`, suppresses the audit-trail section (Reported / Edited /
   * Reviewed) and the "Reviewer remarks" field — used by the inline
   * expansion panels where those values already appear as table columns.
   * The View sheet and mobile card expand always show them (default `true`).
   * This is intentionally separate from `compact` because mobile cards are
   * both compact=true AND showSubmitterReviewer=true (no columns to
   * duplicate from).
   */
  showSubmitterReviewer?: boolean
  /**
   * Portal supervisor view (Task 9) — when `false`, hides everything that
   * deep-links into an admin-gated route: the Change Status block
   * (MovementStatusActions), "Open Full Editor", Print, "Create Assignment
   * Order →", the attachments admin deep-link, the DMC cross-link, and the
   * "full report page" hint text. Default `true` (today's admin behavior,
   * nothing hidden).
   */
  viewerIsAdmin?: boolean
  /**
   * Base path for the guard-name profile link (both the inline header here
   * and the caller's own header, e.g. MovementViewSheet's DialogTitle).
   * Role-adaptive so a supervisor's link lands on a portal-accessible
   * profile route instead of the admin-gated one. `null` renders the name
   * as plain text (no link). Default is the admin employees route.
   */
  guardProfileBase?: string | null
  /**
   * Classification axis — `canEditSection(access, 'deployment')`, computed
   * server-side and threaded down. When false the Change Status block is
   * suppressed: every transition it offers pairs
   * requireSectionEdit('deployment') server-side, so leaving it wired renders
   * buttons that fail on click. The read affordances around it (Open Full
   * Editor, Print, the DMC cross-link) stay — the editor is itself read-only
   * for this viewer via AdminEditPanel's forceReadOnly.
   *
   * Defaults to FALSE so a caller that forgets to thread it fails closed.
   * Separate from `viewerIsAdmin` because the two narrow different axes: a
   * supervisor is not an admin at all, a read-only admin is one who may look
   * but not write.
   */
  canEdit?: boolean
  /** Whether the viewer may act on a Resignation the nightly run filed (canActOnAutoFiledResignation). Absent = no: an auto-filed row shows no change-status buttons. */
  canActOnAutoFiledResignation?: boolean
  /** The card's Details region already shows Position and Contact and its own Open/Print links: hide them here
   *  (Open Full Editor and Print). "View DMC" stays. Default false: the View sheet, Queue and Borrowed are unchanged. */
  identityInHead?: boolean
  /** Hide the Change Status block (Records: status changes live in the Action menu, §10.4). Default false. */
  hideChangeStatus?: boolean
  /** Show the AO control number at the top of the typed details (read lazily with them). Default false. */
  showAoControlNo?: boolean
  /** Nothing below 12 px (field labels, role pills, badges, call numbers): the Guard Movement card's Details and the
   *  Out Guards / New Guards / Records expanded rows. Default false: Queue, Borrowed and the View sheet are unchanged. */
  largeText?: boolean
}

/**
 * Pure-presentational body. Lazy-fetches typed details on mount. Both the
 * Sheet and the inline ExpandedPanel render this same body.
 */
export default function MovementDetailsBody({
  row,
  showHeader,
  compact = false,
  showSubmitterReviewer = true,
  viewerIsAdmin = true,
  guardProfileBase = '/dashboard/admin/human-resources/employees',
  canEdit = false,
  canActOnAutoFiledResignation = false,
  identityInHead = false,
  hideChangeStatus = false,
  showAoControlNo = false,
  largeText = false,
}: Props) {
  const status = statusPill(row.review_status)

  return (
    <LargeTextContext.Provider value={largeText}>
      {showHeader && (
        <div className="space-y-1.5">
          <div className="flex items-center gap-2 flex-wrap">
            <MovementChip type={row.movement_type} />
            <SystemFiledBadge row={row} />
            {row.movement_type === 'request_back_to_duty' && row.rbtd_is_discipline_case && (
              <DisciplineCasePill reason={`${row.rbtd_violation_count ?? 0} violation(s)`} />
            )}
            <span className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-medium ${status.cls}`}>
              {status.label}
            </span>
            {row.submitted_by_admin && (
              <span className="inline-block rounded-full bg-purple-100 text-purple-800 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide" title="Submitted by admin personnel">
                Admin
              </span>
            )}
            {row.duplicate_of && (
              <span className="inline-block rounded-full bg-rose-100 text-rose-800 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide" title="Duplicate of another row (same guard, type, date, detachment)">
                Duplicate
              </span>
            )}
          </div>
          <div className="text-base font-medium mt-1">
            {row.guard_id && guardProfileBase ? (
              <Link
                href={`${guardProfileBase}/${row.guard_id}`}
                className={`text-blue-700 hover:text-blue-900 hover:underline ${TAP_MD} inline-flex items-center md:inline`}
              >
                {row.guard_name}
              </Link>
            ) : (
              row.guard_name
            )}
          </div>
          <div className="text-xs text-gray-500">
            {row.guard_code && <span className="font-mono">{row.guard_code} · </span>}
            {row.detachment_name || '—'}
          </div>
        </div>
      )}

      <div className="space-y-3">
        {!compact && !identityInHead && row.guard_position && (
          <Field label="Position" value={row.guard_position} />
        )}

        {/* Guard contact — tap-to-call. Shown in the full View sheet only; the
            collapsed mobile card already surfaces a compact tap-to-call line, so
            repeating it in the card's inline expand (compact) would be redundant. */}
        {!compact && !identityInHead && row.guard_contact_number && (
          <Field label="Contact" value={<PhoneNumber value={row.guard_contact_number} />} />
        )}

        {!compact && (
          <div className="grid grid-cols-2 gap-3">
            <Field label="Start date" value={fmtDate(row.effective_date)} />
            <Field label="End date" value={fmtDate(row.expected_return)} />
          </div>
        )}

        <Field
          label="Reason / notes"
          value={
            row.notes && row.notes.trim()
              ? <p className="whitespace-pre-wrap break-words">{row.notes}</p>
              : <span className="text-gray-400">—</span>
          }
        />

        {row.training_warning && (
          <Field
            label="Training gap at filing"
            value={trainingWarningSummary(row.training_warning)}
          />
        )}

        {showSubmitterReviewer && (
          <Field
            label="Reviewer remarks"
            value={
              row.reviewer_notes && row.reviewer_notes.trim()
                ? <p className="whitespace-pre-wrap break-words">{row.reviewer_notes}</p>
                : <span className="text-gray-400">—</span>
            }
          />
        )}

        <TypedDetails movementId={row.id} movementType={row.movement_type} Field={Field} SectionHeader={SectionHeader} compact={compact} viewerIsAdmin={viewerIsAdmin} canEdit={canEdit} showAoControlNo={showAoControlNo} />

        {showSubmitterReviewer && (
          <div className="border-t border-gray-100 pt-3 grid grid-cols-1 gap-2">
            <Field
              label="Reported"
              value={
                <span className="inline-flex flex-wrap items-center gap-1.5">
                  <span><PhtDateTime value={row.created_at} preset="medium" /></span>
                  {row.supervisor_name && (
                    <span className="text-gray-400">· {row.supervisor_name}</span>
                  )}
                  <RolePill name={row.supervisor_name} isAdmin={!!row.submitted_by_admin} large={largeText} />
                </span>
              }
            />
            {row.updated_at && row.updated_at !== row.created_at && (
              <Field
                label="Edited"
                value={
                  <span className="inline-flex flex-wrap items-center gap-1.5">
                    <span><PhtDateTime value={row.updated_at} preset="medium" /></span>
                    {row.edited_by_name && (
                      <span className="text-gray-400">· {row.edited_by_name}</span>
                    )}
                    <RolePill name={row.edited_by_name} isAdmin={!!row.edited_by_is_admin} large={largeText} />
                  </span>
                }
              />
            )}
            {row.reviewed_at && (
              <Field
                label="Reviewed"
                value={
                  <span className="inline-flex flex-wrap items-center gap-1.5">
                    <span><PhtDateTime value={row.reviewed_at} preset="medium" /></span>
                    {row.reviewer_name && (
                      <span className="text-gray-400">· {row.reviewer_name}</span>
                    )}
                    <RolePill name={row.reviewer_name} isAdmin={!!row.reviewer_is_admin} large={largeText} />
                  </span>
                }
              />
            )}
          </div>
        )}

        {/* Approving an RBTD leads straight into an Assignment Order that
            returns the guard to duty, so the training gap is decision-
            relevant right here — not only once the AO form is open. Same
            row/status gate as the Change Status block below (skip dead
            rows), narrowed to RBTD only since this panel renders for every
            movement type. */}
        {row.movement_type === 'request_back_to_duty' &&
          viewerIsAdmin &&
          row.guard_id &&
          !['cancelled', 'withdrawn'].includes(row.review_status) && (
            <TrainingEligibilityWarning
              guardId={row.guard_id}
              guardName={row.guard_name}
              advisoryClause="the request can still be approved"
            />
        )}

        {/* Change Status section — the SectionHeader provides the labelled-
            divider treatment from the design mock. MovementStatusActions
            already has its own small "Change status" sub-label inside; that
            remains untouched per task constraints. Gate together so the section
            header never floats alone above a terminal (null) render: a status of
            'cancelled' or 'withdrawn' has no available transitions and no
            canWithdraw, so the component returns null — in that case we skip
            the header too, keeping the panel clean. Also admin-only — this is
            the review workflow, gated on viewerIsAdmin for the portal — and
            edit-only, gated on canEdit so a read-only deployment
            classification doesn't get transition buttons the server refuses. */}
        {viewerIsAdmin && canEdit && !hideChangeStatus && !isSystemFiledImportReturn(row) && (!isAutoFiledResignation(row) || canActOnAutoFiledResignation) && !['cancelled', 'withdrawn'].includes(row.review_status) && (
          <>
            <SectionHeader>Change Status</SectionHeader>
            <MovementStatusActions
              rowId={row.id}
              status={row.review_status}
              movementType={row.movement_type}
              isDisciplineCase={row.rbtd_is_discipline_case ?? false}
              autoFiledResignation={isAutoFiledResignation(row)}
              hideLabel
            />
          </>
        )}

        {/* Admin-only hint — references "the full report page", an
            admin-gated route a portal supervisor can't reach. */}
        {viewerIsAdmin && (
          <div className="bg-blue-50 border border-blue-100 rounded-md px-3 py-2 text-xs text-blue-800">
            Photos and full edit are available on the full report page.
          </div>
        )}

        {/* Action links — consistent across Sheet + inline panel. All admin-
            gated deep links (full editor, print, DMC cross-link) — hidden
            entirely for the portal supervisor view. */}
        {viewerIsAdmin && (
        <div className="flex flex-col gap-2 pt-1">
          {!identityInHead && (
          <a
            href={`/dashboard/admin/deployment/guard-movement/${row.id}`}
            className={`w-full text-center text-sm px-4 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700 ${TAP_MD} block`}
          >
            Open Full Editor
          </a>
          )}
          {!identityInHead && isPrintableRow(row) && (
            <a
              href={`/dashboard/admin/deployment/guard-movement/${row.id}/print`}
              target="_blank"
              rel="noopener noreferrer"
              className={`w-full text-center text-sm px-4 py-2 bg-white border border-gray-300 text-gray-700 rounded-md hover:bg-gray-50 ${TAP_MD} block`}
            >
              {row.movement_type === 'for_interview' ? 'Print Interview Order' :
               row.movement_type === 'for_ojt'        ? 'Print OJT Order' :
                                                        'Print Assignment Order'}
            </a>
          )}
          {/* Cross-section jump: the detachment's DMC (time record / manpower
              coverage) so admin can check this guard's absence against the
              DMC for the leave period. Detachment is pre-filtered; admin
              picks the period. Admin-only route (/dashboard/admin/manhour/dmc)
              — not in the task's explicit hide-list, but points into the same
              admin-gated surface as the other links here, so gated too. */}
          {row.detachment_id && (
            <a
              href={`/dashboard/admin/manhour/dmc?det=${row.detachment_id}`}
              className={`w-full text-center text-sm px-4 py-2 bg-white border border-gray-300 text-gray-700 rounded-md hover:bg-gray-50 ${TAP_MD} block`}
            >
              View DMC{row.detachment_name ? ` — ${row.detachment_name}` : ''}
            </a>
          )}
        </div>
        )}
      </div>
    </LargeTextContext.Provider>
  )
}

// Lazy-load the typed columns + 3rd-day call list when the body mounts. Keeps
// the parent table query lean (it only selects the fields it actually shows).
function TypedDetails({
  movementId,
  movementType,
  Field,
  SectionHeader,
  compact,
  viewerIsAdmin,
  canEdit,
  showAoControlNo = false,
}: {
  movementId: string
  movementType: string
  Field: (props: { label: string; value: React.ReactNode }) => React.JSX.Element
  SectionHeader: (props: { children: React.ReactNode }) => React.JSX.Element
  /** Compact = inline expansion. Skip the typed sub-forms (SL screening,
   *  recalled guard, etc) so the inline panel stays a quick glance. The
   *  Sheet (compact=false) shows them all. */
  compact: boolean
  /** Gates the "Create Assignment Order →" link and the attachments admin
   *  deep-link — both point into admin-gated routes. */
  viewerIsAdmin: boolean
  /** Deployment edit right — the "Create Assignment Order →" link also needs it (it opens the movement form). */
  canEdit: boolean
  /** The card's Details region: show the AO control number first. */
  showAoControlNo?: boolean
}) {
  const largeText = useContext(LargeTextContext)
  const [data, setData] = useState<any | null>(null)
  // The viewing link of one of this movement's attachment columns (null when the column is empty).
  const att = (col: string) => storedAttachmentHref(movementId, col, data?.[col])
  const [thirdDayCalls, setThirdDayCalls] = useState<any[] | null>(null)
  const [borrowedToName, setBorrowedToName] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    const supabase = createClient()
    ;(async () => {
      const { data: full } = await (supabase as any)
        .from('guard_movement_reports')
        .select('*')
        .eq('id', movementId)
        .maybeSingle()
      if (cancelled) return
      setData(full ?? {})

      // 3rd-day call list — only relevant for SL/EL/Pat/Mat
      if (['on_sick_leave', 'on_emergency_leave', 'on_paternity_leave', 'on_maternity_leave', 'on_201_completion_leave'].includes(movementType)) {
        const { data: calls } = await (supabase as any)
          .from('leave_3rd_day_status')
          .select('id, report_date, contacted_by, contact_number, condition_update, created_at')
          .eq('parent_movement_id', movementId)
          .order('report_date', { ascending: false })
        if (cancelled) return
        setThirdDayCalls((calls ?? []) as any[])
      } else {
        setThirdDayCalls([])
      }

      // Borrowed-to detachment name
      if (full?.borrowed_to_detachment_id) {
        const { data: det } = await (supabase as any)
          .from('detachments')
          .select('name')
          .eq('id', full.borrowed_to_detachment_id)
          .maybeSingle()
        if (cancelled) return
        setBorrowedToName(det?.name ?? null)
      }
    })()
    return () => { cancelled = true }
  }, [movementId, movementType])

  if (!data) return null

  const isOverdue = data.expected_return && data.expected_return < todayPHT()
  const flagMissingThirdDay =
    thirdDayCalls !== null
    && thirdDayCalls.length === 0
    && ['on_sick_leave', 'on_emergency_leave', 'on_paternity_leave', 'on_maternity_leave', 'on_201_completion_leave'].includes(movementType)
    && isOverdue

  return (
    <>
      {/* Inline expansion (compact) skips the per-type sub-forms — those are
          reserved for the deeper View Sheet so the inline panel stays a
          quick glance. The 3rd Day Updates list below runs either way. */}
      {showAoControlNo && data.ao_control_no && (
        <Field label="AO control number" value={String(data.ao_control_no)} />
      )}
      {!compact && (
      <>
      {/* Common shift */}
      {data.shift && (
        <Field label="Shift" value={data.shift === 'DS' ? 'Day Shift' : 'Night Shift'} />
      )}

      {/* Under Investigation */}
      {movementType === 'under_investigation' && (
        <>
          <SectionHeader>Under Investigation</SectionHeader>
          <Field label="Deviation" value={data.ui_deviation} />
          <Field label="Recommended Return to Office" value={data.ui_recommended_return_date ? fmtDate(data.ui_recommended_return_date) : null} />
          <Field label="Explanation" value={<Attachment href={att('ui_explanation_url')} />} />
          <Field label="IAS" value={<Attachment href={att('ui_ias_url')} />} />
          <Field label="Others" value={<Attachment href={att('ui_others_url')} />} />
        </>
      )}

      {/* Terminal exits — sub-reason taxonomy (resigned / dismissed /
          backout / awol_permanent) + the Desirable? flag (resignations) and
          May re-apply? flag (dismissals). Only when captured: historical rows
          predate the fields and should render nothing, not an empty section. */}
      {EXIT_SUB_REASON_MOVEMENT_TYPES.has(movementType) &&
        (data.exit_sub_reason ||
          (movementType === 'resigned' && typeof data.desirable === 'boolean') ||
          (movementType === 'dismissed' && typeof data.may_reapply === 'boolean')) && (
        <>
          <SectionHeader>Exit Details</SectionHeader>
          {data.exit_sub_reason ? (
            <Field label="Sub-reason" value={exitSubReasonLabel(String(data.exit_sub_reason))} />
          ) : null}
          {movementType === 'resigned' && typeof data.desirable === 'boolean' && (
            <Field label="Desirable?" value={data.desirable ? 'Yes' : 'No — undesirable'} />
          )}
          {movementType === 'dismissed' && typeof data.may_reapply === 'boolean' && (
            <Field label="May re-apply?" value={data.may_reapply ? 'Yes' : 'No — blacklisted'} />
          )}
        </>
      )}

      {/* Suspension */}
      {movementType === 'suspended' && (
        <>
          <SectionHeader>Suspension</SectionHeader>
          <Field label="Deviation" value={data.susp_deviation} />
          <Field
            label="Return after suspension"
            value={data.susp_return_after === null || data.susp_return_after === undefined ? null : (data.susp_return_after ? 'Yes' : 'Do Not Return')}
          />
        </>
      )}

      {/* Sick Leave Screening */}
      {movementType === 'on_sick_leave' && (
        <>
          <SectionHeader>Sick Leave Screening</SectionHeader>
          <ScreeningCriteriaFields
            textedSupv={data.scr_texted_supv} textedAt={data.scr_texted_at}
            textedPerson={data.scr_texted_person} textedHref={att('scr_texted_attachment_url')}
            calledSupv={data.scr_called_supv} calledAt={data.scr_called_at}
            calledPerson={data.scr_called_person} calledHref={att('scr_called_attachment_url')}
            proofPresented={data.scr_proof_presented} proofHref={att('scr_proof_attachment_url')}
            showThirdDay thirdDayCount={thirdDayCalls?.length ?? null}
          />
          {(data.sl_called_by || data.sl_answered_by || data.sl_sakit || data.sl_planned_medicine || data.sl_used_medicine || data.sl_count_3mo != null || data.sl_duty_count_before_leave || data.sl_kailangan || data.sl_evidence || data.sl_attachment_url) && (
            <>
              <SectionHeader>Original Leave-Filing Detail</SectionHeader>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Called By"   value={data.sl_called_by} />
                <Field label="Answered By" value={data.sl_answered_by} />
              </div>
              <Field label="Date & Time Called" value={data.sl_called_at ? formatPhtDateTime(data.sl_called_at, 'medium') : null} />
              <Field label="Sakit"               value={data.sl_sakit} />
              <Field label="Planong bilhing gamot" value={data.sl_planned_medicine} />
              <Field label="Ginamit na gamot"      value={data.sl_used_medicine} />
              <Field label="Bilang ng SL sa loob ng 3 buwan" value={data.sl_count_3mo} />
              <Field label="Bilang ng duty bago nag leave" value={data.sl_duty_count_before_leave} />
              <Field label="Kailangan"        value={data.sl_kailangan} />
              <Field label="Dagdag Ebidensiya" value={data.sl_evidence} />
              <Field label="Attachment" value={<Attachment href={att('sl_attachment_url')} />} />
            </>
          )}
        </>
      )}

      {/* Emergency Leave Screening */}
      {movementType === 'on_emergency_leave' && (
        <>
          <SectionHeader>Emergency Leave Screening</SectionHeader>
          <ScreeningCriteriaFields
            textedSupv={data.scr_texted_supv} textedAt={data.scr_texted_at}
            textedPerson={data.scr_texted_person} textedHref={att('scr_texted_attachment_url')}
            calledSupv={data.scr_called_supv} calledAt={data.scr_called_at}
            calledPerson={data.scr_called_person} calledHref={att('scr_called_attachment_url')}
            proofPresented={data.scr_proof_presented} proofHref={att('scr_proof_attachment_url')}
            showThirdDay thirdDayCount={thirdDayCalls?.length ?? null}
          />
          {(data.el_called_by || data.el_answered_by || data.el_emergency || data.el_planned_medicine || data.el_used_medicine || data.el_count_3mo != null || data.el_duty_count_before_leave || data.el_kailangan || data.el_evidence || data.el_attachment_url) && (
            <>
              <SectionHeader>Original Leave-Filing Detail</SectionHeader>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Called By"   value={data.el_called_by} />
                <Field label="Answered By" value={data.el_answered_by} />
              </div>
              <Field label="Date & Time Called" value={data.el_called_at ? formatPhtDateTime(data.el_called_at, 'medium') : null} />
              <Field label="Emergency"           value={data.el_emergency} />
              <Field label="Planong bilhing gamot" value={data.el_planned_medicine} />
              <Field label="Ginamit na gamot"      value={data.el_used_medicine} />
              <Field label="Bilang ng EL sa loob ng 3 buwan" value={data.el_count_3mo} />
              <Field label="Bilang ng duty bago nag leave" value={data.el_duty_count_before_leave} />
              <Field label="Kailangan"        value={data.el_kailangan} />
              <Field label="Dagdag Ebidensiya" value={data.el_evidence} />
              <Field label="Attachment" value={<Attachment href={att('el_attachment_url')} />} />
            </>
          )}
        </>
      )}

      {/* Vacation Leave */}
      {movementType === 'on_vacation_leave' && (
        <>
          <SectionHeader>Vacation Leave</SectionHeader>
          <Field label="Location during leave" value={data.vl_location_during_leave} />
          <Field label="Proof Ticket" value={<Attachment href={att('vl_proof_ticket_url')} />} />
        </>
      )}

      {/* Training Leave */}
      {movementType === 'on_training_leave' && (
        <>
          <SectionHeader>Training Leave</SectionHeader>
          <Field label="Course Type"     value={data.tl_course_type} />
          <Field label="Training School" value={data.tl_training_school} />
          <Field label="Attachment" value={<Attachment href={att('tl_attachment_url')} />} />
        </>
      )}

      {/* AWOL Verified */}
      {movementType === 'awol_confirmed' && (
        <>
          <SectionHeader>AWOL Verified</SectionHeader>
          <Field label="Attachment" value={<Attachment href={att('awol_attachment_url')} />} />
        </>
      )}

      {/* Paternity Leave */}
      {movementType === 'on_paternity_leave' && (
        <>
          <SectionHeader>Paternity Leave</SectionHeader>
          <Field label="Marriage Certificate" value={<Attachment href={att('pl_marriage_cert_url')} />} />
          <SectionHeader>Paternity Leave Screening</SectionHeader>
          <ScreeningCriteriaFields
            textedSupv={data.scr_texted_supv} textedAt={data.scr_texted_at}
            textedPerson={data.scr_texted_person} textedHref={att('scr_texted_attachment_url')}
            calledSupv={data.scr_called_supv} calledAt={data.scr_called_at}
            calledPerson={data.scr_called_person} calledHref={att('scr_called_attachment_url')}
            proofPresented={data.scr_proof_presented} proofHref={att('scr_proof_attachment_url')}
            showThirdDay={false}
          />
        </>
      )}

      {/* Maternity Leave */}
      {movementType === 'on_maternity_leave' && (
        <>
          <SectionHeader>Maternity Leave</SectionHeader>
          <Field label="Birth Certificate" value={<Attachment href={att('ml_birth_cert_url')} />} />
          <SectionHeader>Maternity Leave Screening</SectionHeader>
          <ScreeningCriteriaFields
            textedSupv={data.scr_texted_supv} textedAt={data.scr_texted_at}
            textedPerson={data.scr_texted_person} textedHref={att('scr_texted_attachment_url')}
            calledSupv={data.scr_called_supv} calledAt={data.scr_called_at}
            calledPerson={data.scr_called_person} calledHref={att('scr_called_attachment_url')}
            proofPresented={data.scr_proof_presented} proofHref={att('scr_proof_attachment_url')}
            showThirdDay={false}
          />
        </>
      )}

      {/* On Duty - Borrowed */}
      {movementType === 'on_duty_borrowed' && (
        <>
          <SectionHeader>On Duty — Borrowed</SectionHeader>
          <Field label="Borrowed by Detachment" value={borrowedToName} />
        </>
      )}

      {/* Request Back to Duty */}
      {movementType === 'request_back_to_duty' && (
        <>
          <SectionHeader>Back-to-Duty Screening</SectionHeader>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Leave Type"           value={data.rbtd_leave_type} />
            <Field label="Duty before leave"    value={data.rbtd_duty_count_before_leave} />
            <Field label="SL/EL past 30 days"   value={data.rbtd_sl_el_count_30d} />
            <Field
              label="3rd-day Updates"
              value={data.rbtd_third_day_update_count == null ? null : (
                <span className={data.rbtd_third_day_update_count === 0 ? 'text-red-700 font-semibold' : ''}>
                  {data.rbtd_third_day_update_count}
                  {data.rbtd_third_day_update_count === 0 && ' ⚠'}
                </span>
              )}
            />
          </div>
          <Field label="Leave Start" value={data.rbtd_leave_start ? fmtDate(data.rbtd_leave_start) : null} />
          <Field label="Leave End"   value={data.rbtd_leave_end   ? fmtDate(data.rbtd_leave_end)   : null} />

          <SectionHeader>Compliance Criteria</SectionHeader>
          <ScreeningCriteriaFields
            textedSupv={data.rbtd_texted_supv} textedAt={data.rbtd_time_texted_supv}
            textedPerson={data.rbtd_texted_person_name} textedHref={att('rbtd_texted_attachment_url')}
            calledSupv={data.rbtd_called_supv} calledAt={data.rbtd_time_called_supv}
            calledPerson={data.rbtd_called_person_name} calledHref={att('rbtd_called_attachment_url')}
            proofPresented={data.rbtd_proof_presented_bool} proofHref={att('rbtd_proof_attachment_url')}
            showThirdDay={data.rbtd_leave_type === 'on_sick_leave' || data.rbtd_leave_type === 'on_emergency_leave'}
            thirdDayCount={data.rbtd_third_day_update_count ?? null}
          />

          <Field label="Violation"       value={data.rbtd_violation} />
          <Field
            label="Recommendation"
            value={
              data.rbtd_recommendation === 'back_to_duty' ? 'Back to Duty'
              : data.rbtd_recommendation === 'do_not_return' ? 'Do Not Return'
              : null
            }
          />
          <Field label="Attachment" value={<Attachment href={att('rbtd_attachment_url')} />} />
        </>
      )}

      {/* Discipline Endorsement — RBTD Tab 3 (Phase 8 admin review) */}
      {movementType === 'request_back_to_duty' && (
        data.rbtd_ias_record_id ||
        data.rbtd_guard_explanation_url ||
        data.rbtd_eligible_hazard_pay ||
        data.rbtd_return_to_office_at
      ) && (
        <>
          <SectionHeader>Discipline Endorsement</SectionHeader>
          {data.rbtd_ias_record_id && (
            <Field
              label="IAS"
              value={
                <span className="text-xs text-gray-500">
                  Record {data.rbtd_ias_record_id}
                  {' — '}
                  <span className="italic">
                    Download from supervisor form (Phase 5 PDF render)
                  </span>
                </span>
              }
            />
          )}
          {data.rbtd_guard_explanation_url && (
            <Field
              label="Guard's Explanation"
              value={<Attachment href={att('rbtd_guard_explanation_url')} />}
            />
          )}
          {data.rbtd_eligible_hazard_pay && (
            <Field
              label="Hazard Pay"
              value={
                data.rbtd_atd_attachment_url ? (
                  <span className="inline-flex flex-wrap items-center gap-1.5">
                    <span>Eligible</span>
                    <span className="text-gray-400">— ATD: </span>
                    <Attachment href={att('rbtd_atd_attachment_url')} />
                  </span>
                ) : (
                  'Eligible'
                )
              }
            />
          )}
          {data.rbtd_return_to_office_at && (
            <Field
              label="Recommended Return to Office"
              value={formatPhtDateTime(data.rbtd_return_to_office_at, 'medium')}
            />
          )}
        </>
      )}

      {/* Next step callout — AO suggestion for acknowledged back-to-duty.
          The informational text stays visible for both roles (it's just a
          status hint); only the "Create Assignment Order →" link — which
          deep-links into the admin-gated GM queue with a prefill — is
          admin-only. */}
      {movementType === 'request_back_to_duty' &&
       data.review_status === 'acknowledged' &&
       data.rbtd_recommendation === 'back_to_duty' && (
        <div className="rounded border border-emerald-200 bg-emerald-50 p-3">
          <p className="text-sm font-semibold text-emerald-900">Next step: Issue Assignment Order</p>
          {data.rbtd_return_to_office_at && (
            <p className="text-xs text-emerald-800 mt-1">
              Supervisor recommended return: <PhtDateTime value={data.rbtd_return_to_office_at} preset="medium" />
            </p>
          )}
          {viewerIsAdmin && canEdit && (
            <Link
              href={
                `/dashboard/admin/deployment/guard-movement` +
                `?new=${data.guard_id ?? ''}` +
                `&type=assignment_order` +
                (data.detachment_id ? `&det=${data.detachment_id}` : '')
              }
              // `inline-flex items-center md:inline-block` rather than the
              // constant alone: an `inline-block` CTA honours the floor but
              // TOP-ALIGNS its label (measured lbl@7.76 inside a 44px box), and
              // centring it costs nothing on desktop — 32px and lbl@7.76 at
              // 1024, byte-identical to pristine.
              className={`mt-2 rounded bg-emerald-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-emerald-700 ${TAP_MD} inline-flex items-center md:inline-block`}
            >
              Create Assignment Order →
            </Link>
          )}
        </div>
      )}

      {/* Recalled Guard — always render for recalled-eligible movement types
          so admins can see at a glance that the section exists (and whether
          the supervisor filled it in). */}
      {RECALLED_FORM_TYPES.has(movementType) && (
        <>
          <SectionHeader>Recalled Guard</SectionHeader>
          <Field label="Name"        value={data.recalled_guard_data?.guard_name} />
          <Field label="Recalled by" value={data.recalled_guard_data?.recalled_by_supervisor_id} />
          <div className="grid grid-cols-2 gap-3">
            <Field label="Time Texted"  value={data.recalled_guard_data?.time_texted} />
            <Field label="Time Called"  value={data.recalled_guard_data?.time_called_supv} />
            <Field label="Time Arrived" value={data.recalled_guard_data?.time_arrived} />
            <Field label="Hours Duty"   value={data.recalled_guard_data?.no_of_hours_duty} />
          </div>
          <Field label="Hazard Pay" value={data.recalled_guard_data?.eligible_hazard_pay ? 'Eligible' : null} />
        </>
      )}

      {/* Extended (Outgoing) Guard — same always-render rule. */}
      {RECALLED_FORM_TYPES.has(movementType) && (
        <>
          <SectionHeader>Extended (Outgoing) Guard</SectionHeader>
          <Field label="Name" value={data.extended_guard_data?.guard_name} />
          <div className="grid grid-cols-2 gap-3">
            <Field
              label="Shift"
              value={
                data.extended_guard_data?.shift === 'DS' ? 'Day Shift'
                : data.extended_guard_data?.shift === 'NS' ? 'Night Shift'
                : null
              }
            />
            <Field label="Post Assigned"    value={data.extended_guard_data?.post_assigned} />
            <Field label="Regular Duty End" value={data.extended_guard_data?.end_time_regular_duty} />
            <Field label="Time Out"         value={data.extended_guard_data?.time_out} />
            <Field label="Hours Extended"   value={data.extended_guard_data?.no_of_hours_extended} />
          </div>
        </>
      )}
      </>
      )}

      {/* Attachments — surface in compact mode (inline panels) so admins can
          see at a glance whether files were uploaded, with a direct link to
          the full report page where photos are viewable. In non-compact mode
          (View Sheet) the full TypedDetails per-type attachment links above
          already show individual files; we still add the count summary here
          for consistency. Uses data.photo_urls from the select('*') full
          fetch — NOT row.attachment_count which is only populated on the
          main queue route. */}
      {(() => {
        const urls: string[] = Array.isArray(data.photo_urls) ? (data.photo_urls as string[]) : []
        if (urls.length === 0) return null
        const countText = `📎 ${urls.length} ${urls.length === 1 ? 'file' : 'files'}`
        return (
          <Field
            label="Attachments"
            value={
              viewerIsAdmin ? (
                <a
                  href={`/dashboard/admin/deployment/guard-movement/${movementId}`}
                  className={`inline-flex items-center gap-1 text-blue-600 hover:underline ${TAP_MD}`}
                >
                  {countText}
                </a>
              ) : (
                <span className="inline-flex items-center gap-1">{countText}</span>
              )
            }
          />
        )
      })()}

      {/* 3rd Day Updates list — always render, even in compact mode. The
          supervisor-follow-up state is too important to bury behind a
          "View" click. In compact mode the header shows the count + overdue
          badge as a quick summary; the full call list still renders below. */}
      {thirdDayCalls !== null && (
        <>
          <SectionHeader>
            3rd Day Updates{' '}
            {compact ? (
              <span>
                · {thirdDayCalls.length} filed
                {flagMissingThirdDay && (
                  <span className="ml-1.5 text-red-600 font-semibold">· overdue ⚠</span>
                )}
              </span>
            ) : (
              <>
                ({thirdDayCalls.length})
                {flagMissingThirdDay && <span className="ml-2 text-red-600">⚠ missing</span>}
              </>
            )}
          </SectionHeader>
          {flagMissingThirdDay && (
            <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
              No 3rd-day calls were filed during this leave. Required for SL / EL / Paternity / Maternity.
            </div>
          )}
          {thirdDayCalls.length === 0 ? (
            <p className="text-xs text-gray-400 italic">No calls logged.</p>
          ) : (
            <ul className="space-y-2 text-xs">
              {thirdDayCalls.map((c) => (
                <li key={c.id} className="border border-gray-200 rounded px-3 py-2">
                  <div className="flex items-center justify-between text-gray-500">
                    <span className="tabular-nums">{c.report_date}</span>
                    <span>{c.contacted_by ?? '—'}</span>
                  </div>
                  {c.contact_number && <div className={`text-gray-700 font-mono ${largeText ? 'text-xs' : 'text-[10px]'}`}><PhoneNumber value={c.contact_number} /></div>}
                  {c.condition_update && <div className="text-gray-700 mt-1 whitespace-pre-wrap break-words">{c.condition_update}</div>}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </>
  )
}
