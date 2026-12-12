'use client'

// components/movements/MovementMobileCardList.tsx
//
// Shared mobile card list for the Guard Movement surfaces that don't run
// through the QueuePageShell — Tracker (Out Guards), New Guards, and Records.
//
// The phone card (design §10.2), top to bottom: name link + code (+ call-supervisor icon, Out Guards), at most two
// chips, ONE fact line, then [main] [Action ···] [Details ▾]. Everything else (detachment, supervisor, contact,
// position, coverage, flags, files, review) lives in the Details region (MovementCardDetails).
//
// These pages expose interactive status transitions via the shared MovementRowActions menu — same component used
// in the desktop table.

import { useState } from 'react'
import { Phone } from 'lucide-react'
import { CARD_GRID_CLASS, type CardCols } from '@/lib/use-card-columns'
import type { Row } from '@/app/dashboard/admin/deployment/guard-movement/GuardMovementSection'
import { isAutoFiledResignation, isSystemFiledImportReturn } from '@/lib/movements/system-filed'
import MovementChip from '@/components/movements/MovementChip'
import MovementCardDetails from '@/components/movements/MovementCardDetails'
import MovementRowActions, { type MovementRowActionsProps } from '@/components/movements/MovementRowActions'
import { cardChips, cardFact, hasNoRecord, isBulkSelectable, type CardTab } from '@/app/dashboard/admin/deployment/guard-movement/tracker/row-display'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import type { ModalGuard } from '@/lib/movements/modal-guard'
import type { MovementStatus } from '@/lib/movements/status-transitions'
import type { BackfillTarget } from '@/app/dashboard/admin/deployment/guard-movement/tracker/backfill'
import { cn } from '@/lib/utils'
import { TAP_ALWAYS, TAP_ICON_ALWAYS } from '@/lib/ui/tap-target'

/** Build a BackfillTarget from a status-only row (mirrors TrackerSection's
 *  backfillTargetFor) — shared by the select checkbox and the "File missing
 *  record →" button so the 9-field literal isn't duplicated. */
function backfillTargetFor(row: Row): BackfillTarget {
  return {
    guardId: row.guard_id,
    guardName: row.guard_name,
    guardCode: row.guard_code,
    detachmentId: row.detachment_id,
    detachmentName: row.detachment_name,
    movementType: row.movement_type,
    outSince: row.out_since ?? null,
    prefillEffectiveDate: row.backfill?.effectiveDate ?? null,
    prefillSource: row.backfill?.source ?? null,
  }
}

type CardActionProps = {
  /** Which tab context drives the Actions menu item visibility. */
  tab: MovementRowActionsProps['tab']
  /** Whether the current admin can edit this movement. */
  canEdit: boolean
  /** Whether the viewer may act on a Resignation the nightly run filed (canActOnAutoFiledResignation). Absent = no (fail closed): the menu then offers such a row nothing to change. */
  canActOnAutoFiledResignation: boolean
  /** Whether the current user is a super admin (gates Delete). */
  isSuperAdmin: boolean
  /** True when this section treats all rows as overdue (Overdue bucket). */
  isOverdue?: boolean
  /** Callback to open the file-movement modal (Out Guards only). */
  onChipClick?: (guard: ModalGuard, type: string) => void
  /** Callback to open the quick-file modal (tracker only — mirrors TrackerSection). */
  onQuickFile?: (guard: ModalGuard, kind: 'movement' | 'request', prefillType?: string) => void
  /** Set of guard IDs currently selected for bulk "Mark returned". */
  selectedIds?: Set<string>
  /** Toggle-select callback — present only when canEdit is true. */
  onToggleSelect?: (target: BackfillTarget) => void
  /** Open the File-missing-record dialog for one status-only row. */
  onBackfill?: (target: BackfillTarget) => void
  /** Base route for the "Print →" deep link and MovementRowActions' default
   *  editHref. Default is the admin GM base. */
  basePath: string
  /** Portal supervisor view (Task 9) — hides the Print link, narrows
   *  MovementRowActions' menu, and hides admin-only links inside the
   *  expanded MovementDetailsBody. Default true (today's admin behavior). */
  viewerIsAdmin: boolean
  /** Base path for guard-name profile links (row 2 + status-only "View
   *  profile →"). Role-adaptive; null renders plain text. */
  guardProfileBase: string | null
}

/** The main button of a New Guards row with no acknowledged report (§8.7, §10.5): open the filed report waiting for
 *  review, else (an editor with a profile link and no post) assign a post. Rows that have a movement id get no
 *  special button here. Shared with the desktop table. */
export function newGuardsPrimary(
  r: Row,
  o: { basePath: string; guardProfileBase: string | null; canEdit: boolean; viewerIsAdmin: boolean },
): MovementRowActionsProps['primary'] {
  if (r.pending_report) return { label: 'Report waiting for review', href: `${o.basePath}/${r.pending_report.id}` }
  if (!r.detachment_id && o.viewerIsAdmin && o.canEdit && o.guardProfileBase) {
    return { label: 'Assign post', href: `${o.guardProfileBase}/${r.guard_id}` }
  }
  return undefined
}

function MovementMobileCard({ row, actionProps, today, selectMode }: { row: Row; actionProps: CardActionProps; today: string; selectMode: boolean }) {
  const [open, setOpen] = useState(false)
  const tab = actionProps.tab as CardTab
  const noRecord = hasNoRecord(row)
  const chips = cardChips(row, tab)
  const fact = cardFact(row, tab, today)
  const detailsId = `gm-card-details-${row.id || row.guard_id}`
  const selectable = selectMode && !!actionProps.onToggleSelect && isBulkSelectable(row)
  const selected = noRecord && !!actionProps.selectedIds?.has(row.guard_id)

  // Build the onFile callback for this specific row (mirrors TrackerSection:360-363).
  const modalGuard = { id: row.guard_id, full_name: row.guard_name, guard_code: row.guard_code, guard_position: row.guard_position, detachment_id: row.detachment_id }
  const onFile = actionProps.onChipClick ? (type: string) => actionProps.onChipClick!(modalGuard, type) : undefined
  const onQuickFileForRow = actionProps.onQuickFile
    ? (kind: 'movement' | 'request') => actionProps.onQuickFile!(modalGuard, kind)
    : undefined

  // The one main button (§10.5): no-record rows file / open the missing report; a movement-backed overdue Out Guards row marks returned.
  const primary: MovementRowActionsProps['primary'] = noRecord
    ? tab === 'new-guards'
      ? newGuardsPrimary(row, actionProps)
      : row.pending_report
        ? { label: 'Open report', href: `${actionProps.basePath}/${row.pending_report.id}` }
        : actionProps.onBackfill ? { label: 'File missing record', onClick: () => actionProps.onBackfill!(backfillTargetFor(row)) } : undefined
    : tab === 'out-guards' && actionProps.canEdit && onFile
      ? { label: 'Mark returned', onClick: () => onFile('assignment_order') }
      : undefined
  const note = tab === 'out-guards' && actionProps.isOverdue && row.id
    ? (row.last_nudge?.at
        ? <>Nudged {row.last_nudge.count ?? 1}× · last <PhtDateTime value={row.last_nudge.at} preset="medium" /></>
        : row.nudge_unavailable ? 'Nudge history unavailable' : 'Not yet nudged')
    : undefined

  // Call the supervisor straight from the card face (Out Guards): a 44 px icon in the name row.
  const sc = row.supervisor_contact
  const callTel = tab === 'out-guards' && sc && !sc.phoneUnavailable && sc.phone ? sc.phone.replace(/[^\d+]/g, '') : null

  return (
    <article
      aria-label={row.guard_name}
      onClick={(e) => {
        // Links, buttons, inputs and the open Details region never toggle the card.
        if ((e.target as HTMLElement).closest('button,a,input,textarea,label,[role="button"],[role="region"]')) return
        setOpen((v) => !v)
      }}
      className={cn('rounded-lg border border-gray-200 bg-white p-3 space-y-1.5', TAP_ALWAYS, selected ? 'ring-1 ring-blue-400' : '')}
    >
      <div className="flex items-center gap-2">
        {selectable && (
          <label className={cn('inline-flex items-center justify-center', TAP_ICON_ALWAYS)}>
            {/* tap-ok: native checkbox — the wrapping <label> carries TAP_ICON_ALWAYS and is the real 44px target. */}
            <input
              type="checkbox"
              aria-label={`Select ${row.guard_name}`}
              checked={actionProps.selectedIds?.has(row.guard_id) ?? false}
              onChange={() => actionProps.onToggleSelect!(backfillTargetFor(row))}
              className="size-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
            />
          </label>
        )}
        {/* flex-wrap: after a long name the code drops to its own 16 px line, not a 24 px text line (the 200 px card-face budget). */}
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
          {row.guard_id && actionProps.guardProfileBase ? (
            <a
              href={`${actionProps.guardProfileBase}/${row.guard_id}`}
              className={cn('text-[15px] font-semibold text-blue-700 hover:text-blue-900 hover:underline', TAP_ALWAYS, 'inline-flex items-center')}
            >
              {row.guard_name}
            </a>
          ) : (
            <span className={cn('text-[15px] font-semibold text-gray-900', TAP_ALWAYS, 'inline-flex items-center')}>{row.guard_name}</span>
          )}
          {row.guard_code && <span className="font-mono text-xs text-gray-500">{row.guard_code}</span>}
        </div>
        {callTel && (
          <a
            href={`tel:${callTel}`}
            aria-label={`Call supervisor for ${row.guard_name}`}
            className={cn('inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-blue-700 hover:bg-gray-100', TAP_ICON_ALWAYS)}
          >
            <Phone className="size-5" aria-hidden="true" />
          </a>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {chips.map((c) => c.kind === 'movement'
          ? <MovementChip key="movement" type={c.type} />
          : <span key="status" className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${c.cls}`}>{c.label}</span>)}
      </div>

      <p className="text-xs text-gray-600">{fact}</p>

      {/* A flagged record with a newer report still waiting for review (never set on any other record row): its own link, beside the main button (the desktop table does the same). */}
      {!noRecord && row.pending_report && (
        <a
          href={`${actionProps.basePath}/${row.pending_report.id}`}
          className={cn('inline-flex items-center rounded-md border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-xs text-amber-800 hover:underline', TAP_ALWAYS)}
        >
          Report waiting for review
        </a>
      )}

      {/* The menu items portal out of the card but their clicks still bubble to it through the React tree: they must not toggle Details. */}
      <div onClick={(e) => e.stopPropagation()}>
        <MovementRowActions
          variant="card"
          statusOnly={noRecord}
          movementId={row.id}
          movementType={row.movement_type}
          reviewStatus={row.review_status as MovementStatus}
          isDisciplineCase={!!row.rbtd_is_discipline_case}
          tab={actionProps.tab}
          isOverdue={actionProps.isOverdue}
          canEdit={actionProps.canEdit}
          isSuperAdmin={actionProps.isSuperAdmin}
          basePath={actionProps.basePath}
          viewerIsAdmin={actionProps.viewerIsAdmin}
          onFile={onFile}
          onQuickFile={onQuickFileForRow}
          primary={primary}
          guardId={row.guard_id}
          guardName={row.guard_name}
          guardCode={row.guard_code}
          detachmentName={row.detachment_name}
          startDate={row.effective_date}
          expectedReturn={row.expected_return}
          reason={row.notes}
          submittedByName={row.supervisor_name}
          submittedAt={row.created_at}
          systemFiledImportReturn={isSystemFiledImportReturn(row)}
          autoFiledResignation={isAutoFiledResignation(row)}
          canActOnAutoFiledResignation={actionProps.canActOnAutoFiledResignation}
          details={{ open, onToggle: () => setOpen((v) => !v), controlsId: detailsId }}
        />
      </div>

      {open && (
        <div className="border-t border-gray-100 pt-2">
          <MovementCardDetails
            row={row}
            tab={tab}
            id={detailsId}
            viewerIsAdmin={actionProps.viewerIsAdmin}
            guardProfileBase={actionProps.guardProfileBase}
            canEdit={actionProps.canEdit}
            canActOnAutoFiledResignation={actionProps.canActOnAutoFiledResignation}
            basePath={actionProps.basePath}
            note={note}
            hideChangeStatus={tab === 'records'}
            today={today}
          />
        </div>
      )}
    </article>
  )
}

type Props = {
  rows: Row[]
  /** Message rendered when `rows` is empty. */
  emptyMessage?: string
  // ── Actions menu props (required — pass appropriate values per tab) ──────────
  /** Which GM tab this list lives in — drives the Actions menu items and the card's chips / fact line. */
  tab: CardTab
  /** Show the bulk-select checkbox on bulk-selectable rows (default false: phones opt in with "Select"). */
  selectMode?: boolean
  /** Whether the current admin can edit movements. */
  canEdit: boolean
  /** Whether the viewer may act on a Resignation the nightly run filed (canActOnAutoFiledResignation). Absent = no (fail closed): the menu then offers such a row nothing to change. */
  canActOnAutoFiledResignation?: boolean
  /** Whether the current user is a super admin (gates Delete action). */
  isSuperAdmin: boolean
  /** True when this section treats all rows as overdue (Overdue bucket).
   *  Mirrors the section-level `overdueActions` flag in TrackerSection. */
  isOverdue?: boolean
  /** Callback to open the file-movement modal (Out Guards tab only).
   *  When provided, each card builds a per-row closure matching TrackerSection's
   *  onFile pattern (TrackerSection:360-363). */
  onChipClick?: (guard: ModalGuard, type: string) => void
  /** Callback to open the quick-file modal (tracker only — mirrors TrackerSection).
   *  When provided, each card shows file_movement/file_request in the Actions menu
   *  and a "File request →" link on status-only rows. */
  onQuickFile?: (guard: ModalGuard, kind: 'movement' | 'request', prefillType?: string) => void
  /** Number of columns for the card grid (default 1 — single-column stack). */
  columns?: CardCols
  /** Set of guard IDs currently selected for bulk "Mark returned". */
  selectedIds?: Set<string>
  /** Toggle-select callback — present only when canEdit is true. Only called
   *  for is_status_only rows. */
  onToggleSelect?: (target: BackfillTarget) => void
  /** Open the File-missing-record dialog for one status-only row. */
  onBackfill?: (target: BackfillTarget) => void
  /** Base route for the "Print →" deep link and MovementRowActions' default
   *  editHref. Default '/dashboard/admin/deployment/guard-movement' (today's
   *  admin behavior). Its tracker-specific/overdue-tier callers don't pass
   *  this — the default covers them too since they all live under that base. */
  basePath?: string
  /** Portal supervisor view (Task 9) — hides the Print link, narrows the
   *  MovementRowActions menu to copy/quick-file only, and hides admin-only
   *  links inside the expanded MovementDetailsBody. Default true (today's
   *  admin behavior, nothing hidden). Its tracker-specific imports
   *  (overdueTier etc.) are unaffected — they're driven by the optional
   *  tracker-only props above, which the portal simply won't pass. */
  viewerIsAdmin?: boolean
  /** Base path for guard-name profile links (row 2 + status-only "View
   *  profile →"). Role-adaptive; null renders plain text (no link). Default
   *  is the admin employees route. */
  guardProfileBase?: string | null
  /** Today's PHT date (YYYY-MM-DD), server-computed via todayPHT() — feeds
   *  the "Out since Nd" day count. Never derive from Date.now() here, or the
   *  server HTML and the device clock can disagree and fail hydration. */
  today: string
}

/** Card list used by Tracker (Out Guards), New Guards, and Records.
 *  Caller controls where it's rendered (mobile-only or desktop-too via
 *  the wrapping container's responsive classes).
 *
 *  Each card carries the Actions ⋯ menu (MovementRowActions) in Row 1,
 *  pushed to the far right so it doesn't collide with the chip cluster. */
export default function MovementMobileCardList({
  rows,
  emptyMessage = 'No items in this section.',
  tab,
  selectMode = false,
  canEdit,
  canActOnAutoFiledResignation = false,
  isSuperAdmin,
  isOverdue = false,
  onChipClick,
  onQuickFile,
  columns = 1,
  selectedIds,
  onToggleSelect,
  onBackfill,
  basePath = '/dashboard/admin/deployment/guard-movement',
  viewerIsAdmin = true,
  guardProfileBase = '/dashboard/admin/human-resources/employees',
  today,
}: Props) {
  const actionProps: CardActionProps = {
    tab, canEdit, canActOnAutoFiledResignation, isSuperAdmin, isOverdue, onChipClick, onQuickFile, selectedIds, onToggleSelect, onBackfill,
    basePath, viewerIsAdmin, guardProfileBase,
  }

  if (rows.length === 0) {
    return (
      <div className="bg-white border border-gray-200 rounded-lg px-4 py-6 text-sm text-gray-400 text-center">
        {emptyMessage}
      </div>
    )
  }
  return (
    <div className={`grid grid-cols-1 ${CARD_GRID_CLASS[columns as CardCols]} items-start gap-2 ${columns > 1 ? '' : 'md:max-w-4xl'}`}>
      {rows.map((r) => (
        // Prefer the movement id; fall back to guard_id only for status-only
        // rows (id=''), where several rows would otherwise share the empty id.
        // Order matters: guard_id first looks equivalent but collides on every
        // REAL row, because one guard legitimately has many movement records
        // (repeat leaves, RBTDs) and they collapse onto a single key — React
        // may then duplicate or omit cards.
        <MovementMobileCard key={r.id || r.guard_id} row={r} actionProps={actionProps} today={today} selectMode={selectMode} />
      ))}
    </div>
  )
}
