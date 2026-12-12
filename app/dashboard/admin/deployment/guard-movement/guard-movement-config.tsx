// app/dashboard/admin/deployment/guard-movement/guard-movement-config.tsx
//
// Per-page configuration consumed by QueuePageShell. This file is server-
// safe (no 'use client') so page.tsx (a server component) can pass it
// down. Action wiring (the `onTransition` field) is supplied by
// GuardMovementClient.tsx, not here, so this file stays tree-shakeable
// for testing.

import { Fragment, type ReactNode } from 'react'
import type {
  ColumnDef,
  MobileFieldsConfig,
  MobileFieldsContext,
  FilterBarConfig,
  StatusTaxonomyEntry,
  MetricCardSpec,
} from '@/components/admin/queue-page/types'
import MovementRowActions from '@/components/movements/MovementRowActions'
import { isAutoFiledResignation, isSystemFiledImportReturn } from '@/lib/movements/system-filed'
import Link from 'next/link'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import type { MovementStatus } from '@/lib/movements/status-transitions'
import { GM_SECTION_ORDER, type GmSectionId } from '@/lib/movements/queue-filter'
import MovementChip from '@/components/movements/MovementChip'
import SystemFiledBadge from '@/components/movements/SystemFiledBadge'
import MovementViewSheet from '@/components/movements/MovementViewSheet'
import { ReasonCell } from '@/components/movements/ReasonCell'
import { RolePill } from '@/components/movements/RolePill'
import { dateRangePieces, fmtDateRangeParts, isPrintableForReviewRow } from '@/lib/movements/format'
import type { Row as MovementSectionRow } from '@/lib/movements/types'
import { trainingWarningTooltip, type TrainingWarningSnapshot } from '@/lib/movements/training-warning'
import DisciplineCasePill from '@/components/movements/DisciplineCasePill'
import {
  deriveDeploymentCategory,
  DEPLOYMENT_CATEGORY_LABEL,
  DEPLOYMENT_SUBGROUP_LABEL,
} from '@/lib/movements/deployment-category'
import ArrivalChip from '@/components/arrival-soundoff/ArrivalChip'
import CoverageCell from './CoverageCell'
import { TAP_ALWAYS, TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { StatusChip } from '@/components/ui/status-chip'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { queueCardChip, queueCardFact, proofText } from './queue-card'
import type { RbtdProof } from '@/lib/movements/rbtd-proof'

// "↩ was Sick Leave" — humanize the snapshotted parent-leave key. prior_status
// holds a movement-type/status key (e.g. on_sick_leave); fall back to humanizing.
function leaveLabel(key: string | null | undefined): string | null {
  if (!key) return null
  return (MOVEMENT_LABEL as Record<string, string>)[key]
    ?? key.replace(/^on_/, '').replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

// DEPLOYED-row category badge + smart "From" pill. Renders only for
// assignment_order rows (Spec A §5.3-5.4). Pure data in → JSX out, so it is
// safe across the server→client boundary the queue shell renders through.
function DeployedTags({ r }: { r: GuardMovementRow }) {
  if (r.movement_type !== 'assignment_order') return null
  const { category, subGroup } = deriveDeploymentCategory({
    priorStatus: r.prior_status,
    priorDetachmentId: r.prior_detachment_id,
    detachmentId: r.detachment_id,
  })
  let from: string | null = null
  if (category === 'back_to_duty') from = `From: ${leaveLabel(r.prior_status) ?? '—'}`
  else if (category === 'transferred') from = `Reassigned from ${r.prior_detachment_name ?? '—'}`
  else if (category === 'fresh') {
    from = r.prior_status === 'new_guard' ? 'New Guard' : `From: ${leaveLabel(r.prior_status) ?? '—'}`
  }
  const catText =
    DEPLOYMENT_CATEGORY_LABEL[category] + (subGroup ? ` · ${DEPLOYMENT_SUBGROUP_LABEL[subGroup]}` : '')
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1.5">
      <span className="inline-flex items-center rounded-full bg-emerald-100 text-emerald-800 px-2 py-0.5 text-[10px] font-medium">
        {catText}
      </span>
      {from && (
        <span className="inline-flex items-center rounded-full bg-gray-100 text-gray-700 px-2 py-0.5 text-[10px] font-medium">
          {from}
        </span>
      )}
    </div>
  )
}

/** The Queue Details' extras (the phone card's old "View leave →" link and the deployed category / "Reassigned from …" tags), moved off the face. */
export function QueueDetailsExtras({ r }: { r: GuardMovementRow }) {
  const isReturn = r.review_status === 'approved_back_to_duty' || r.review_status === 'back_to_duty'
  if (!(isReturn && r.returns_from_movement_id) && r.movement_type !== 'assignment_order') return null
  return (
    <div className="mt-3 space-y-1 text-sm">
      {isReturn && r.returns_from_movement_id && (
        <a
          href={`/dashboard/admin/deployment/guard-movement/${r.returns_from_movement_id}`}
          className={cn(TAP_ALWAYS, 'inline-flex items-center text-blue-700 hover:underline')}
        >
          View leave →
        </a>
      )}
      <DeployedTags r={r} />
    </div>
  )
}

// ---------------------------------------------------------------------------
// Row shape — merged 30+-field shape covering every field the queue page,
// MovementViewSheet, and admin-detail panel render.
//
// The legacy `supervisor_id` FK was dropped from guard_movement_reports in
// migration 20260520140000_drop_supervisor_id_column.sql; submitter
// identity now lives entirely in `submitted_by` (auth user id) resolved
// via `userIdToName`.
// ---------------------------------------------------------------------------

export type GuardMovementRow = {
  // ── identity + state
  id: string
  movement_type: string           // keys ∈ Object.keys(MOVEMENT_LABEL)
  review_status: MovementStatus   // review_status, NOT status

  // ── guard
  guard_id: string
  guard_name: string
  guard_code: string
  guard_position: string
  guard_photo_url: string | null
  guard_contact_number: string | null   // tap-to-call on the mobile card + View sheet

  // ── detachment
  detachment_id: string | null
  detachment_name: string | null

  // ── dates + notes
  effective_date: string
  expected_return: string | null
  notes: string | null
  reviewer_notes: string | null
  created_at: string
  reviewed_at: string | null
  updated_at: string | null

  // ── display labels for auth-user FKs
  supervisor_name: string         // submitted_by → employee.full_name → profile fallback
  submitted_by?: string | null    // raw filer id; system-filed predicates key on it
  reviewer_name: string | null
  edited_by_name: string | null
  submitted_by_admin: boolean
  reviewer_is_admin: boolean
  edited_by_is_admin: boolean

  // ── bookkeeping / dedup
  applied_to_status: boolean | null
  duplicate_of: string | null
  training_warning: TrainingWarningSnapshot | null

  // ── special-purpose payloads
  recalled_replacement_name: string | null
  attachment_count: number
  photo_urls: string[]            // free-form attachments (separate from typed-form fields)

  // ── AO-printable columns (read by MovementViewSheet and the [id]/print path)
  ao_control_no: string | null
  ao_report_time: string | null
  ao_shift: 'DS' | 'NS' | null
  ao_sic_id: string | null
  ao_sounded_off: boolean | null
  ao_sounded_off_at: string | null

  // ── cancellation (new columns from Task 5.2 migration)
  cancelled_at: string | null
  cancelled_by: string | null     // auth.users.id
  cancel_reason: string | null

  // ── snapshot for option-(b) revert (new columns from Task 5.2 migration)
  prior_status: string | null
  prior_detachment_id: string | null
  // Resolved at query time (prior_detachment_id → name) for the "Reassigned
  // from <X>" pill on transferred deployments (Spec A §5.4).
  prior_detachment_name: string | null

  // ── withdrawal (Task 9.3)
  withdrawn_at: string | null
  withdrawn_by: string | null     // auth.users.id
  withdrawn_reason: string | null

  // ── RBTD discipline flags (Phase 6)
  rbtd_is_discipline_case: boolean | null
  rbtd_violation_count: number | null
  resulting_movement_id: string | null
  // Resolved at query time in the loader for the View-original-leave button.
  returns_from_movement_id: string | null
  // RBTD parent-leave reference (from the form) — drives the "↩ was …" chip + View.
  rbtd_leave_type: string | null
  rbtd_leave_start: string | null
  // The screening recommendation ('back_to_duty' | 'do_not_return'), and (WAITING return requests only, else null) the proof files:
  // links only, the stored references stay on the server (lib/movements/rbtd-proof.ts).
  rbtd_recommendation: string | null
  rbtd_proof: RbtdProof | null
  // An APPROVED back-to-duty request whose guard is already on duty (employees.status in the on-duty set): the request has
  // nothing left to do and is closed with "Close request (already on duty)". False for every other row.
  guard_already_on_duty: boolean

  // ── Arrival sound-off overlay (deployed rows only; null for all other sections)
  arrivalOverlay?: import('@/lib/deployment-soundoff/overlay').ArrivalOverlay | null

  // ── Live Relievers + MDDBDO for the home detachment (lib/demand/relievers.ts).
  // Attached on the Queue page (withRelievers) and rendered under the detachment
  // name. Undefined when the page didn't compute it (RelieverCoverageCell then
  // renders nothing). Plain data → RSC-safe.
  relievers?: import('@/lib/demand/relievers').PoolFigures | null
  // Main-detachment name when the home detachment is a sub (figures are then the POOL's; admin-only, spec §6.2/§8).
  pooledWith?: string | null
  // ── Today coverage (IDOF authorized vs on-duty) for the Coverage column badge.
  coverage?: { authorized: number; onDuty: number } | null
}

// ---------------------------------------------------------------------------
// Section taxonomy (#2609 PR 3b-1) — the Queue answers "who is waiting for my
// approval to return to duty?" first. Top to bottom:
//   1. Waiting for your approval to return to duty — the back-to-duty requests
//      (RBTD) still to review: pending / needs review (possible duplicate) /
//      flagged. Each section holds the status named in `status`; the shell reads
//      `taxonomy.status ?? id` (the ids never contain ':' — they become HTML ids).
//   2. Approved — waiting for Assignment Order (approved_back_to_duty).
//   3. Other reports to review — pending / needs review / flagged of every OTHER
//      movement type (an RBTD row never shows here).
//   4. Done — finished lists, folded away by default.
// ---------------------------------------------------------------------------

const GROUP_WAITING = 'Waiting for your approval to return to duty'
const GROUP_APPROVED = 'Approved — waiting for Assignment Order'
const GROUP_OTHER = 'Other reports to review'
const GROUP_DONE = 'Done'

export const TAXONOMY_BY_SECTION: Record<GmSectionId, StatusTaxonomyEntry> = {
  rbtd_pending: {
    id: 'rbtd_pending', status: 'pending', label: 'Pending approval', tone: 'pending', groupLabel: GROUP_WAITING,
    emptyTitle: 'No pending return requests', // the client swaps in 'No one is waiting for return approval' when all three waiting lists are empty in an unnarrowed view
  },
  rbtd_needs_review: {
    id: 'rbtd_needs_review', status: 'needs_review', label: 'Needs review (possible duplicate)', tone: 'needs_review', groupLabel: GROUP_WAITING,
  },
  rbtd_flagged: { id: 'rbtd_flagged', status: 'flagged', label: 'Flagged', tone: 'flagged', groupLabel: GROUP_WAITING },
  approved_back_to_duty: {
    id: 'approved_back_to_duty', label: 'Approved — waiting for Assignment Order', tone: 'approved_back_to_duty', groupLabel: GROUP_APPROVED,
  },
  pending: { id: 'pending', label: 'Pending', tone: 'pending', groupLabel: GROUP_OTHER },
  needs_review: { id: 'needs_review', label: 'Needs Review', tone: 'needs_review', groupLabel: GROUP_OTHER },
  flagged: { id: 'flagged', label: 'Flagged', tone: 'flagged', groupLabel: GROUP_OTHER },
  // Done lists: folded by default (the page opens one a link points at) and outside "Select all matching" (open lists only).
  acknowledged: { id: 'acknowledged', label: 'Acknowledged', tone: 'acknowledged', defaultCollapsed: true, outsideSelectAll: true, groupLabel: GROUP_DONE },
  deployed: { id: 'deployed', label: 'Deployed', tone: 'deployed', defaultCollapsed: true, outsideSelectAll: true, groupLabel: GROUP_DONE },
  borrowed: { id: 'borrowed', label: 'Borrowed', tone: 'borrowed', defaultCollapsed: true, outsideSelectAll: true, groupLabel: GROUP_DONE },
  cancelled: { id: 'cancelled', label: 'Cancelled', tone: 'cancelled', defaultCollapsed: true, outsideSelectAll: true, groupLabel: GROUP_DONE },
  withdrawn: { id: 'withdrawn', label: 'Withdrawn', tone: 'cancelled', defaultCollapsed: true, outsideSelectAll: true, groupLabel: GROUP_DONE },
}

/** Every rendered section's taxonomy entry, in page order. */
export const MOVEMENT_STATUS_TAXONOMY: StatusTaxonomyEntry[] = GM_SECTION_ORDER.map((id) => TAXONOMY_BY_SECTION[id])

// ---------------------------------------------------------------------------
// Transitions — re-exported from the data-only state machine descriptor in
// lib/movements/transitions-data.ts (server-safe; same module is imported by
// the runtime guard in status-transitions.ts so the two never drift).
// ---------------------------------------------------------------------------

export { MOVEMENT_ALLOWED_TRANSITIONS } from '@/lib/movements/transitions-data'

export const MOVEMENT_TRANSITIONS_REQUIRING_REASON = new Set<string>(['flagged', 'withdrawn'])
export const MOVEMENT_TRANSITIONS_WITH_OPTIONAL_REASON = new Set<string>(['cancelled'])

// ---------------------------------------------------------------------------
// Column definitions — desktop columns for the Queue tab:
// #, MOVEMENT, GUARD, DETACHMENT, DATE, ARRIVAL, REASON, REMARKS,
// SUBMITTED / EDITED BY, ACTIONS (injected in GuardMovementClient.tsx).
// Replacement column is intentionally omitted (recalled replacement info lives
// on the detail view sheet). The Status column and Attachments column were
// removed in Task 4: status is visible via per-status section headers (desktop)
// and via the status pill in mobile cards; attachments move to the expanded
// panel (Task 5). MovementChip + ReasonCell + RemarksCell + RolePill +
// fmtDateRange are imported from GuardMovementSection so the
// queue and tracker render rows identically.
// ---------------------------------------------------------------------------

/** Adapt the queue's typed row to the legacy `Row` shape MovementViewSheet
 *  and other tracker-side helpers expect. The fields are a strict subset. */
export function toLegacyRow(r: GuardMovementRow): MovementSectionRow {
  return {
    id:                  r.id,
    movement_type:       r.movement_type,
    guard_id:            r.guard_id,
    guard_name:          r.guard_name,
    guard_code:          r.guard_code,
    guard_position:      r.guard_position,
    guard_contact_number: r.guard_contact_number,
    detachment_id:       r.detachment_id ?? '',
    detachment_name:     r.detachment_name ?? '—',
    effective_date:      r.effective_date,
    expected_return:     r.expected_return,
    notes:               r.notes,
    reviewer_notes:      r.reviewer_notes,
    review_status:       r.review_status,
    created_at:          r.created_at,
    supervisor_name:     r.supervisor_name,
    submitted_by:        r.submitted_by,
    reviewed_at:         r.reviewed_at,
    reviewer_name:       r.reviewer_name,
    submitted_by_admin:  r.submitted_by_admin,
    reviewer_is_admin:   r.reviewer_is_admin,
    updated_at:          r.updated_at,
    edited_by_name:      r.edited_by_name,
    edited_by_is_admin:  r.edited_by_is_admin,
    duplicate_of:        r.duplicate_of,
    training_warning:    r.training_warning,
    recalled_replacement_name: r.recalled_replacement_name,
    attachment_count:    r.attachment_count,
    relievers:           r.relievers,
    pooledWith:          r.pooledWith,

    rbtd_is_discipline_case: r.rbtd_is_discipline_case,
    rbtd_violation_count:    r.rbtd_violation_count,
    rbtd_recommendation:     r.rbtd_recommendation,
    rbtd_proof:              r.rbtd_proof,
  }
}

/** The guard payload the quick-file modal takes (the movement chip, "File Assignment Order"). */
export function quickFileGuardOf(r: GuardMovementRow) {
  return {
    id: r.guard_id,
    full_name: r.guard_name,
    guard_code: r.guard_code,
    guard_position: r.guard_position,
    detachment_id: r.detachment_id ?? '',
  }
}

// Column widths (% of the 1,036 px Queue table; the 2rem select column is the other 32 px, so these sum to 97). Each is the
// column's minimum (12 px leading padding + its widest unbreakable token, or for a sortable header the whole sort button:
// label + 4 gap + 14 icon + 12 button padding - 6 margin; Geist metrics) plus 1-5 px: # 27 (side padding trimmed to 4 px: 4 + three 7.2 px digits = 26, so row 100 reads whole) · Movement 119 (the "Investigation"
// pill needs 118) · Guard 136 (leading padding 4, trailing 0: a 17-letter surname, 129 px wide on Linux and 123 on macOS, ends 133 / 127; the
// content box ends 136) ·
// Detachment 119 (leading padding 4: its sort button ends 118 on Linux) · Date 116 (leading padding 6; pieces never break inside a
// date: the widest, "– May 30, 2026" / "– Nov 30, 2026", end 112 on Linux; a same-month range breaks after its comma) · Arrival 65 (header 47 measured; cell and chip side padding trimmed to 4 px: 4 + 8 + "awaiting" fits; with 12 + 16 the chip ran 10 px past) · Reason 65 · Remarks 75 (long words wrap, see below) · Submitted 99 (name stacked above the
// badge, whose 6 px side padding is trimmed to 4, and the cell's trailing padding to 4: the badge, 73 measured on macOS and 80 on
// Linux, must fit the 84 px content box, or an Edited block's badge pokes out of the block) · Coverage 83 (header 70 measured) · Action 101 (Details button 100).
// "Measured" = Chromium at 1,366 px in Geist (e2e/guard-movement/tab-layout.spec.ts, #2609 PR 3b-2a). CI runs Linux Chromium, which draws
// Geist up to ~3 px wider per word than macOS: measure there (the mcr.microsoft.com/playwright image) before trimming any column.
// Re-derive the sum before widening any column.
export const guardMovementColumns: ColumnDef<GuardMovementRow>[] = [
  // Row number — page-relative ("#" 1..perPage). Index comes from the shell.
  {
    id: '#',
    label: '#',
    width: '2.6%',
    // Side padding 4 px, not the cell's 12: a three-digit row number (page size 100) must fit the 27 px column.
    className: 'text-xs text-gray-400 tabular-nums px-1!',
    render: (_r, i) => i + 1,
  },
  // Movement: chip + inline View / Print links (mirrors tracker exactly).
  {
    id: 'movement',
    label: 'Movement',
    width: '11.5%',
    sortable: { key: 'movement' },
    render: (r, _i, ctx) => (
      <div>
        {/* The chip is a quick-file trigger only when the consumer wired
            onChipClick. Without it (a read-only viewer — filing lands on
            adminSubmitMovement, which pairs requireSectionEdit('deployment'))
            render the bare chip rather than a button that does nothing. */}
        {ctx?.onChipClick ? (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              ctx.onChipClick?.(
                {
                  id: r.guard_id,
                  full_name: r.guard_name,
                  guard_code: r.guard_code,
                  guard_position: r.guard_position,
                  detachment_id: r.detachment_id ?? '',
                },
                r.movement_type,
              )
            }}
            className={cn(TAP_MD, 'text-left hover:opacity-80')}
          >
            <MovementChip type={r.movement_type} />
          </button>
        ) : (
          <MovementChip type={r.movement_type} />
        )}
        <SystemFiledBadge row={r} className="mt-1" />
        {r.guard_already_on_duty && (
          <div className="mt-1">
            <StatusChip tone="warning" icon="attention">Already on duty</StatusChip>
          </div>
        )}
        {r.movement_type === 'request_back_to_duty' && r.rbtd_is_discipline_case && (
          <div className="mt-1">
            <DisciplineCasePill reason={`${r.rbtd_violation_count ?? 0} violation(s)`} />
          </div>
        )}
        {r.movement_type === 'request_back_to_duty' && r.rbtd_recommendation === 'do_not_return' && (
          <div className="mt-1">
            <StatusChip tone="danger">Do not return</StatusChip>
          </div>
        )}
        {r.rbtd_proof && (
          <p className="mt-1 text-xs leading-tight text-muted-foreground">Proof: {proofText(r.rbtd_proof.count)}</p>
        )}
        {r.id && (
          <div className="mt-1 flex items-center gap-2">
            <MovementViewSheet row={toLegacyRow(r)} canEdit={!!ctx?.canEdit} canActOnAutoFiledResignation={!!ctx?.canActOnAutoFiledResignation} />
            {isPrintableForReviewRow(r) && (
              <a
                href={`/dashboard/admin/deployment/guard-movement/${r.id}/print`}
                target="_blank"
                rel="noopener noreferrer"
                className={cn(TAP_MD, 'inline-flex items-center md:inline text-[10px] text-blue-600 hover:underline')}
              >
                Print
              </a>
            )}
          </div>
        )}
        {(r.review_status === 'approved_back_to_duty' || r.review_status === 'back_to_duty') && (
          <div className="mt-1 flex flex-wrap items-center gap-2">
            {leaveLabel(r.prior_status ?? r.rbtd_leave_type) && (
              <span className="inline-flex items-center rounded-full bg-amber-100 text-amber-800 px-2 py-0.5 text-[10px] font-medium">
                ↩ was {leaveLabel(r.prior_status ?? r.rbtd_leave_type)}
              </span>
            )}
            {r.returns_from_movement_id && (
              <a
                href={`/dashboard/admin/deployment/guard-movement/${r.returns_from_movement_id}`}
                className={cn(TAP_MD, 'inline-flex items-center md:inline text-[10px] text-blue-600 hover:underline')}
              >
                View leave →
              </a>
            )}
          </div>
        )}
        <DeployedTags r={r} />
      </div>
    ),
  },
  // Guard: code + position + name link
  {
    id: 'guard',
    label: 'Guard',
    width: '13.1%',
    sortable: { key: 'guard' },
    // No photo in the table (the name link names the guard): the Guard column keeps room for a ~17-character surname at 1,366 px.
    // Leading padding 4 px and trailing 0, not 12 each (a 16 px gutter after Movement; Detachment's own 4 px leading padding is the
    // gutter before it): Linux Chromium draws that surname 129 px wide (macOS 123), and with 12 px trailing the content box ended
    // short of it, so the word broke mid-way. The surname must fit whole (it ends 133 px on Linux, 127 on macOS; the content box
    // ends 136). The anywhere-break is only for longer names, which break rather than spill into Detachment.
    className: 'pl-1! pr-0!',
    render: (r) => (
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          {(r.guard_code || r.guard_position) && (
            <div className="text-[10px] text-gray-500 line-clamp-1">
              {r.guard_code && <span className="font-mono text-gray-400">{r.guard_code}</span>}
              {r.guard_code && r.guard_position && <span className="mx-1 text-gray-300">·</span>}
              {r.guard_position && <span>{r.guard_position}</span>}
            </div>
          )}
          <Link
            href={`/dashboard/admin/human-resources/employees/${r.guard_id}`}
            className={cn(TAP_MD, 'block text-sm font-medium text-blue-700 hover:text-blue-900 hover:underline leading-tight [overflow-wrap:anywhere]')}
          >
            {r.guard_name}
          </Link>
        </div>
      </div>
    ),
  },
  // Detachment
  {
    id: 'detachment',
    label: 'Detachment',
    width: '11.5%',
    sortable: { key: 'detachment' },
    // Leading padding 4 px, not 12: the uppercase "DETACHMENT" sort button ran 8 px past the column in Linux Chromium.
    className: 'text-sm text-gray-700 pl-1!',
    render: (r) => (
      <div className="leading-tight">{r.detachment_name ?? '—'}</div>
    ),
  },
  // Date range — two-line layout: date on line 1, "(N days)" on line 2.
  // Structured via fmtDateRangeParts so the day count never wraps inline.
  {
    id: 'date',
    label: 'Date',
    width: '11.2%',
    sortable: { key: 'start_date', kind: 'date' },
    // Leading padding 6 px, not 12 (an 18 px gutter after Detachment): "– May 30, 2026" ran 2 px past the column in Linux Chromium.
    className: 'text-sm text-gray-900 pl-1.5!',
    render: (r) => {
      const { dateRange, dayLabel } = fmtDateRangeParts(r.effective_date, r.expected_return)
      // A range may wrap between its two dates or after a comma (a same-month range), never inside a date.
      return (
        <div className="leading-tight">
          <div>
            {dateRangePieces(dateRange).map((piece, i) => (
              <Fragment key={i}>{i > 0 && ' '}<span className="whitespace-nowrap">{piece}</span></Fragment>
            ))}
          </div>
          {dayLabel && <div className="text-xs text-gray-500 mt-0.5 whitespace-nowrap">({dayLabel})</div>}
        </div>
      )
    },
  },
  // Arrival sound-off status — only renders for deployed rows (other sections null).
  {
    id: 'arrival',
    label: 'Arrival',
    width: '6.3%',
    // The shared chip is nowrap; in this narrow column its label wraps instead of covering the Reason cell, and a long
    // detachment name in a redeployment label breaks (anywhere) rather than spill into it. Side padding 4 px, not the cell's 12
    // (like "#"), and the chip's 4 (like the Submitted badge): 12 + 16 + "awaiting" ran 10 px past the 65 px column.
    className: 'px-1! [overflow-wrap:anywhere]',
    render: (r) => r.review_status === 'deployed'
      ? (
        <div className="[&>span]:whitespace-normal [&>span]:text-left [&>span]:px-1">
          <ArrivalChip overlay={r.arrivalOverlay} currentDetachmentId={r.detachment_id} />
        </div>
      )
      : null,
  },
  // Reason — supervisor / filing notes (`notes` column). Intentionally NO
  // `width` — this is the flexible column that absorbs the table's slack under
  // the shared fixed layout (fixedTableLayout in GuardMovementClient).
  {
    id: 'reason',
    label: 'Reason',
    width: '6.3%',
    // The shared cell keeps whole words; this 65 px column breaks a long one (anywhere) rather than spill into Remarks.
    render: (r) => <div className="[&_button]:[overflow-wrap:anywhere]"><ReasonCell text={r.notes} /></div>,
  },
  // Remarks — admin reviewer notes (`reviewer_notes`). The static render is
  // READ-ONLY (this module is server-safe/module-scope and cannot close over
  // the viewer's canEdit); GuardMovementClient swaps in the editable
  // RemarksCell render when the viewer has deployment edit rights — same
  // closure pattern as the Actions column there.
  {
    id: 'remarks',
    label: 'Remarks',
    width: '7.2%',
    render: (r) =>
      r.reviewer_notes
        // Same long-word break as Reason (the editable RemarksCell is a textarea, which already wraps).
        ? <div className="[&_button]:[overflow-wrap:anywhere]"><ReasonCell text={r.reviewer_notes} /></div>
        : <span className="text-xs text-gray-400">—</span>,
  },
  // Submitted / Edited by
  {
    id: 'submitter',
    label: 'Submitted / Edited by',
    width: '9.6%',
    // Trailing padding 4 px, not 12 (a 16 px gutter before Coverage): Linux Chromium draws the 9 px "SUPERVISOR" badge 80 px wide
    // (macOS 73), 5 px past the 76 px content box, so an Edited block's badge poked out of the block.
    className: 'pr-1!',
    render: (r) => (
      // Name above its badge (they do not fit side by side in 99 px); the badge's side padding is trimmed here, not in the shared
      // RolePill, so its "SUPERVISOR" (about 70 px) fits the column.
      <div className="text-xs text-gray-700 space-y-1.5 [&_.rounded-full]:px-1">
        <div>
          <div className="leading-tight"><PhtDateTime value={r.created_at} preset="medium" /></div>
          <div className="flex flex-col items-start gap-0.5 mt-0.5 max-w-full">
            <span className="text-[11px] text-gray-600 line-clamp-1 self-stretch min-w-0">{r.supervisor_name}</span>
            <RolePill name={r.supervisor_name} isAdmin={!!r.submitted_by_admin} />
          </div>
        </div>
        {r.updated_at && r.updated_at !== r.created_at && (
          <div className="pt-1.5 border-t border-gray-100">
            <div className="text-[10px] font-semibold text-gray-400 uppercase tracking-wide">Edited</div>
            <div className="leading-tight"><PhtDateTime value={r.updated_at} preset="medium" /></div>
            {r.edited_by_name && (
              <div className="flex flex-col items-start gap-0.5 mt-0.5 max-w-full">
                <span className="text-[11px] text-gray-600 line-clamp-1 self-stretch min-w-0">{r.edited_by_name}</span>
                <RolePill name={r.edited_by_name} isAdmin={!!r.edited_by_is_admin} />
              </div>
            )}
          </div>
        )}
      </div>
    ),
  },
  // Coverage — today badge (IDOF authorized vs on-duty) + live Relievers/MDDBDO.
  // Sits just before the Actions column (appended in GuardMovementClient).
  {
    id: 'coverage',
    label: 'Coverage',
    width: '8%',
    // Stacked (label above its figure): the two-column figures grid does not fit an 8% column. The one-word status pill
    // ("Complete") cannot wrap, so its side padding is trimmed here (not in the shared cell, which other tabs use) to fit.
    render: (r) => (
      <div className="[&_.grid]:grid-cols-1 [&_[data-testid=reliever-pill]]:px-1">
        <CoverageCell relievers={r.relievers} pooledWith={r.pooledWith} />
      </div>
    ),
  },
]

// ---------------------------------------------------------------------------
// Mobile fields config
// ---------------------------------------------------------------------------

/** The phone / card face (#2609 PR 3b-2a, design §10.2), top to bottom: name link + code, at most two chips (the movement + the ONE
 *  status that changes what to do), ONE fact line, then the row's buttons (main, "Action ···", Details ▾) in the footer. No photo,
 *  no status pill (Change Status lives in Details), no phone number, no View / Print links (they live in Details). A chip is plain
 *  text, never a button: every control on the face is the 44 px kind and the face stays short. */
export function buildGuardMovementMobileFields(opts: {
  /** The server-computed PHT date (never the device clock): the day counts on the fact line. */
  today: string
  canEdit: boolean
  isSuperAdmin: boolean
  canActOnAutoFiledResignation: boolean
}): MobileFieldsConfig<GuardMovementRow> {
  const rowActions = buildGuardMovementRowActions(opts)
  return {
    primary: (r) => {
      const chip = queueCardChip(r)
      return (
        <div className="space-y-1">
          {/* flex-wrap: after a long name the code drops to its own line instead of squeezing the name */}
          <div className="flex min-w-0 flex-wrap items-center gap-x-2">
            {r.guard_id ? (
              <Link
                href={`/dashboard/admin/human-resources/employees/${r.guard_id}`}
                className={cn('inline-flex items-center text-[15px] font-semibold text-blue-700 hover:text-blue-900 hover:underline', TAP_ALWAYS)}
                onClick={(e) => e.stopPropagation()}
              >
                {r.guard_name}
              </Link>
            ) : (
              <span className={cn('inline-flex items-center text-[15px] font-semibold text-gray-900', TAP_ALWAYS)}>{r.guard_name}</span>
            )}
            {r.guard_code && <span className="font-mono text-xs font-normal text-gray-500">{r.guard_code}</span>}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <MovementChip type={r.movement_type} />
            {chip?.key === 'discipline_case' && <DisciplineCasePill reason={`${r.rbtd_violation_count ?? 0} violation(s)`} />}
            {chip?.key === 'do_not_return' && <StatusChip tone="danger">{chip.label}</StatusChip>}
            {chip?.key === 'already_on_duty' && <StatusChip tone="warning" icon="attention">{chip.label}</StatusChip>}
            {chip?.key === 'possible_duplicate' && <StatusChip tone="warning" icon="attention">{chip.label}</StatusChip>}
            {chip?.key === 'flagged' && <StatusChip tone="danger">{chip.label}</StatusChip>}
            {chip?.key === 'system_filed' && <StatusChip tone="info">{chip.label}</StatusChip>}
            {chip?.key === 'training_gap' && <StatusChip tone="warning" icon="attention">{chip.label}</StatusChip>}
          </div>
          <p className="text-xs font-normal text-gray-600">{queueCardFact(r, opts.today)}</p>
        </div>
      )
    },
    secondary: () => null,
    // The menu items portal out of the card but their clicks still bubble to it through the React tree: they must not toggle Details.
    footer: (r, ctx) => <div className="pt-1.5" onClick={(e) => e.stopPropagation()}>{rowActions(r, ctx, 'card')}</div>,
  }
}

// ---------------------------------------------------------------------------
// Row buttons factory (table cell + card footer)
// ---------------------------------------------------------------------------

/** The row's buttons for the Actions column (variant 'table') and the card footer (variant 'card'): the main button, "Action ···" and
 *  Details ▾ (the shell's expand state, when the page set expandedContent). A factory because canEdit / isSuperAdmin are client values. */
export function buildGuardMovementRowActions(opts: {
  canEdit: boolean
  isSuperAdmin: boolean
  canActOnAutoFiledResignation: boolean
}) {
  return (r: GuardMovementRow, ctx: MobileFieldsContext<GuardMovementRow> | undefined, variant: 'table' | 'card') => (
    <MovementRowActions
      variant={variant}
      movementId={r.id}
      movementType={r.movement_type}
      reviewStatus={r.review_status}
      isDisciplineCase={r.movement_type === 'request_back_to_duty' && r.rbtd_is_discipline_case === true}
      tab="queue"
      canEdit={opts.canEdit}
      guardAlreadyOnDuty={r.guard_already_on_duty}
      isSuperAdmin={opts.isSuperAdmin}
      guardName={r.guard_name}
      guardCode={r.guard_code}
      detachmentName={r.detachment_name}
      startDate={r.effective_date}
      expectedReturn={r.expected_return}
      reason={r.notes}
      submittedByName={r.supervisor_name}
      submittedAt={r.created_at}
      systemFiledImportReturn={isSystemFiledImportReturn(r)}
      autoFiledResignation={isAutoFiledResignation(r)}
      canActOnAutoFiledResignation={opts.canActOnAutoFiledResignation}
      // "File Assignment Order" (the main button of an approved return) is the existing quick-file; a read-only viewer has no onChipClick.
      onFile={ctx?.onChipClick ? (type) => ctx.onChipClick!(quickFileGuardOf(r), type) : undefined}
      // The menu's "File a different movement" / "File a guard request" (the phone card's way to quick-file now the chip is plain text); only for a viewer who can file (onChipClick set).
      onQuickFile={ctx?.onChipClick && ctx.onQuickFile ? (kind) => ctx.onQuickFile!(quickFileGuardOf(r), kind) : undefined}
      details={ctx?.expand ? { open: ctx.expand.open, onToggle: ctx.expand.toggle, controlsId: ctx.expand.controlsId } : undefined}
    />
  )
}

// ---------------------------------------------------------------------------
// Filter bar config
// ---------------------------------------------------------------------------

export const guardMovementFilterConfig: FilterBarConfig = {
  // typePills intentionally omitted — the per-type tile grid rendered above
  // the shell already provides type filtering AND live counts, so the
  // shell's 22-pill row would just duplicate it. The tile grid is the
  // canonical type-filter UX for this page.
  search: { placeholder: 'Search name or code…', defaultValue: '' },
  detachmentPicker: { detLabel: 'Detachment', detSubLabel: '', clearable: true, recentKey: 'gm-filter' },
}

// ---------------------------------------------------------------------------
// SLA metrics builder
// ---------------------------------------------------------------------------

export function buildGuardMovementMetrics(args: {
  pendingCount: number
  oldestPendingDays: number | null
  ackedThisWeek: number
  flaggedUnresolved: number
}): MetricCardSpec[] {
  const { pendingCount, oldestPendingDays, ackedThisWeek, flaggedUnresolved } = args

  const oldestTone =
    (oldestPendingDays ?? 0) >= 3 ? 'red' :
    (oldestPendingDays ?? 0) >= 1 ? 'yellow' :
    'neutral'

  return [
    {
      label: 'Pending',
      value: pendingCount,
      tone: pendingCount >= 5 ? 'yellow' : 'neutral',
    },
    {
      label: 'Oldest pending',
      value: oldestPendingDays != null ? `${oldestPendingDays}d` : '—',
      tone: oldestTone,
      hint: 'Days since submission',
    },
    {
      label: 'Acknowledged this week',
      value: ackedThisWeek,
      tone: 'neutral',
    },
    {
      label: 'Flagged unresolved',
      value: flaggedUnresolved,
      tone: flaggedUnresolved > 0 ? 'yellow' : 'neutral',
    },
  ]
}
