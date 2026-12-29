'use client'

import { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { TriangleAlert, Hourglass, Clock } from 'lucide-react'
import type { GuardRow } from './types'
import { CARD_GRID_CLASS, type CardCols } from '@/lib/use-card-columns'
import {
  COL_NAME, COL_STAT,
  COL_DETACH, COL_CONTACT, COL_CITY, COL_HEIGHT, COL_AGE, COL_EDUCATION,
  COL_DATE, COL_SOUNDOFF, COL_PERIOD, COL_REASON, COL_REMARKS, COL_3RD_DAY, COL_DAYS_DUE,
  COL_ACTION, COL_EW_TENURE, COL_DET_TENURE, COL_OFFENSES, COL_DOC201_EXPIRED,
  THIRD_DAY_UPDATE_STATUSES, formatStatus,
} from './constants'
import { formatOffenseLine } from '@/lib/supervisors-portal/service-record'
import {
  RemarksCell, ContactCell,
  NameLink, StatusBadge, DaysDueCell, doc201TabHref, Doc201Chip,
} from './TableCells'
import { isDoc201SevereOverdue, nextDoc201Mode, shouldShowFilterPill, type Doc201FilterMode } from './doc201-lines'
import { DOC201_GRID_SHORT_LABELS } from '@/lib/doc201/expiry'
import Doc201SlotsPopover from './Doc201SlotsPopover'
import { CardField, CardFields } from '@/components/cards/CardFields'
import { useTableSort, sortIndicator, type SortGetters, type SortState } from '@/components/tables/table-sort'
import { SortLabelButton } from '@/components/tables/SortLabelButton'
import TablePagination, { usePagination } from '@/components/tables/TablePagination'
import ArrivalCell from './ArrivalCell'
import LicenceDutyChip from '@/components/LicenceDutyChip'
import GuardRowActions from './GuardRowActions'
import { useCanFileMovements } from './movement-access'
import { TAP_ALWAYS, TAP_ICON_ALWAYS, TAP_MD } from '@/lib/ui/tap-target'
import { diffDaysPHT } from '@/lib/datetime/pht'

// How each roster section renders its rows. User-toggleable from the roster
// header (RosterTable); defaults to cards on phones, table on desktop.
export type RosterViewMode = 'table' | 'cards'

// Frozen first two columns (md+ only — below md the card view is the default
// and freezing 400px of a phone viewport would leave no room to scroll):
// Status + Guard Name stay visible while the wide tables scroll horizontally.
// left-40 must equal COL_STAT's w-40 — change them together. Solid backgrounds
// are required (floating cells are otherwise transparent) and the z-order is
// header (30) > body cells (20) > in-cell popovers (10).
const STICKY_STAT_TH = 'md:sticky md:left-0 md:z-30 bg-gray-50'
const STICKY_NAME_TH = 'md:sticky md:left-40 md:z-30 bg-gray-50 md:border-r border-gray-200'
const STICKY_STAT_TD = 'md:sticky md:left-0 md:z-20 bg-white'
const STICKY_NAME_TD = 'md:sticky md:left-40 md:z-20 bg-white md:border-r border-gray-200'

// Status-column body cell shared by every section: the existing StatusBadge
// (which carries the PR3 ⚑ flag) plus, beneath it:
//   • PR5b Arrival Sound-off pill + relayed Record-Arrival action (when open obligation).
//   • Spec B2 "Borrowed from {home}" chip for borrowed-in guards (shown at the
//     borrowing detachment).
//   • Spec B2 "Borrowed out → {borrowing}" chip for borrowed-out guards (synthetic
//     rows injected onto the HOME roster by page.tsx — see borrowedOutToName in
//     types.ts). Mutually exclusive with the "Borrowed from" chip per row.
// The arrival pill and the borrowed chips are SEPARATE elements from the ⚑ — never merged.
function StatusCell({
  g, openMovement, showMovement = true, showArrival = true,
}: {
  g: GuardRow
  openMovement: (g: GuardRow) => void
  showMovement?: boolean
  /** When false, the Arrival Sound-off pill is NOT rendered here — the On Duty
   *  table renders it in a dedicated "Sound-off" column instead. Other sections
   *  keep it inline under the status pill. */
  showArrival?: boolean
}) {
  const canFileMovements = useCanFileMovements()
  return (
    <td className={`px-4 py-1.5 ${STICKY_STAT_TD}`}>
      <StatusBadge
        status={g.effectiveStatus ?? g.status}
        sourceMovementType={g.effectiveSourceLeaveType}
        onClick={showMovement && canFileMovements ? () => openMovement(g) : undefined}
        flagged={g.hasFlaggedMovement}
        noticeSequence={g.awol_notice_sequence}
      />
      <StatusExtras g={g} compact />
      {showArrival && g.arrival && <ArrivalCell arrival={g.arrival} guardName={g.fullName} compact />}
    </td>
  )
}

// Borrowed-from / borrowed-out chips, the "active leave on file" mismatch
// warning, and the 201-file expiry chip — shared by the desktop StatusCell and
// the mobile cards so the two views never drift. The expiry chip lives here
// (rather than in the name cell, where it shipped originally) because the
// Guard Name column is narrow and the chip pushed the name onto its own line.
function StatusExtras({ g, compact = false }: {
  g: GuardRow
  /** Table rows: the 201 chip sits tight under the pill, so the two fit a 48px row. */
  compact?: boolean
}) {
  const isBorrowed = (g.effectiveStatus ?? g.status) === 'borrowed'
  const hasDoc201Chip = !!g.doc201 && (g.doc201.expired > 0 || g.doc201.expiring > 0)
  return (
    <>
      {isBorrowed && g.borrowedFromName && (
        <span className="mt-1 inline-flex items-center rounded-full bg-sky-100 px-2 py-0.5 text-xs font-medium text-sky-800">
          Borrowed from {g.borrowedFromName}
        </span>
      )}
      {isBorrowed && g.borrowedOutToName && (
        <span className="mt-1 inline-flex items-center rounded-full bg-sky-100 px-2 py-0.5 text-xs font-medium text-sky-800">
          Borrowed out → {g.borrowedOutToName}
        </span>
      )}
      {g.leaveStatusMismatch && (
        <span
          title={`This guard has an active ${formatStatus(g.leaveStatusMismatch.movementType)} movement on file but is still marked On Duty — their status didn't update. File the movement again (or re-acknowledge it) to put them on leave.`}
          className="mt-1 flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900"
        >
          ⚠ Active {formatStatus(g.leaveStatusMismatch.movementType)} on file
        </span>
      )}
      {g.licence && (
        <span className="mt-1 flex">
          <LicenceDutyChip state={g.licence.state} date={g.licence.date} />
        </span>
      )}
      {/* Own line (flex wrapper) so the chip never crowds the status pill.
          Guarded rather than letting Doc201Chip self-null, so a clean guard
          doesn't leave an empty margin-top row under the pill. */}
      {hasDoc201Chip && (
        <span className={`flex ${compact ? 'mt-0.5 leading-3' : 'mt-1'}`}>
          <Doc201Chip g={g} />
        </span>
      )}
    </>
  )
}

// ── Mobile card views ───────────────────────────────────────────────────────
// The desktop tables are `table-fixed w-max` (horizontally scrollable). On a
// phone that means scrolling sideways to read one guard. The card view renders
// these stacked cards instead — same paginated `rows`, same handlers. The view
// (table vs cards) is user-toggleable per the header control; cards default on
// phones. Each card is expandable (tap "Show details") to reveal the same
// reference fields the desktop "details" toggle shows (City / Address / Height /
// Age / Education) — tap the name for the full profile.
function CardShell({ children }: { children: React.ReactNode }) {
  return <div className="rounded-lg border border-gray-200 bg-white p-3 space-y-2 text-sm">{children}</div>
}

// Shared expand/collapse caret — gray, ▸ (closed) → ▾ (open). Used by every
// roster toggle (the card footer AND the desktop column toggles) so the two
// views share one consistent affordance.
function Caret({ open }: { open: boolean }) {
  return <span className="text-gray-400">{open ? '▾' : '▸'}</span>
}

// Amber count badge for a guard's offenses-on-file — lets supervisors spot
// guards with a record at a glance (mirrors the amber tint on the desktop
// Offenses popover). Renders a muted "0" when there are none.
function OffenseCountBadge({ count, className = '' }: { count: number; className?: string }) {
  if (count <= 0) return <span className={`text-gray-400 ${className}`}>0</span>
  return (
    <span
      title={`${count} offense${count === 1 ? '' : 's'} on file`}
      className={`inline-flex items-center rounded-full bg-amber-100 px-1.5 text-[11px] font-semibold text-amber-800 ${className}`}
    >
      {count}
    </span>
  )
}

// Red count badge for a guard's expired 201 files — surfaces lapsed docs while
// the Expired 201 Files section stays collapsed (mirrors OffenseCountBadge).
// Renders nothing when clean (unlike offenses, a zero here isn't informative).
function Doc201ExpiredCountBadge({ count, className = '' }: { count: number; className?: string }) {
  if (count <= 0) return null
  return (
    <span
      title={`${count} expired 201 file${count === 1 ? '' : 's'}`}
      className={`inline-flex items-center rounded-full bg-red-100 px-1.5 text-[11px] font-semibold text-red-700 ${className}`}
    >
      {count}
    </span>
  )
}

// Amber sibling of the red badge, for docs expiring within 30 days but not yet
// lapsed. Sits after the red one so the ordering reads worst-first.
function Doc201ExpiringCountBadge({ count, className = '' }: { count: number; className?: string }) {
  if (count <= 0) return null
  return (
    <span
      title={`${count} 201 file${count === 1 ? '' : 's'} expiring within 30 days`}
      className={`inline-flex items-center rounded-full bg-amber-100 px-1.5 text-[11px] font-semibold text-amber-800 ${className}`}
    >
      {count}
    </span>
  )
}

// CardField / CardFields (the aligned label/value grid) now live in the shared
// `@/components/cards/CardFields` primitive — imported above and reused by the
// Guard Requests mobile card too, so the two cards stay visually in lock-step.

function CardActions({ children }: { children: React.ReactNode }) {
  return <div className="flex flex-wrap items-center gap-1.5 border-t border-gray-100 pt-2">{children}</div>
}

// Personal Details fields (City / Address / Height / Age / Education) — the same
// set the desktop "details" toggle reveals. Bare <dt>/<dd> pairs so they share
// the card's aligned <CardFields> grid; the toggle lives in <CardExpanders>.
function PersonalDetailFields({ g }: { g: GuardRow }) {
  return (
    <>
      {/* Address already contains the city, so show City only as a fallback when
          there's no full address on file — avoids "City: Quezon City" sitting
          redundantly above "Address: …, Quezon City, Quezon City". */}
      {g.residence
        ? <CardField label="Address">{g.residence}</CardField>
        : <CardField label="City">{g.city ?? '—'}</CardField>}
      <CardField label="Height">{g.height ?? '—'}</CardField>
      <CardField label="Age">{g.age ?? '—'}</CardField>
      <CardField label="Education">{g.education ?? '—'}</CardField>
    </>
  )
}

// One compact footer row holding the Personal Details, Service Record, and
// Expired 201 Files toggles behind a single hairline — replaces the stacked
// full-width bordered toggles that used to cut heavy lines across the card.
function CardExpanders({
  expanded, srExpanded, docExpanded, offenseCount, doc201ExpiredCount, doc201ExpiringCount,
  onTogglePersonal, onToggleService, onToggleDoc201,
}: {
  expanded: boolean
  srExpanded: boolean
  docExpanded: boolean
  offenseCount: number
  doc201ExpiredCount: number
  doc201ExpiringCount: number
  onTogglePersonal: () => void
  onToggleService: () => void
  onToggleDoc201: () => void
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-gray-100 pt-2 text-xs font-medium text-gray-500">
      <button
        type="button" onClick={onTogglePersonal} aria-expanded={expanded}
        className={`inline-flex items-center gap-1 hover:text-gray-800 ${TAP_ALWAYS}`}
      >
        <Caret open={expanded} /> Personal Details
      </button>
      <button
        type="button" onClick={onToggleService} aria-expanded={srExpanded}
        className={`inline-flex items-center gap-1 hover:text-gray-800 ${TAP_ALWAYS}`}
      >
        <Caret open={srExpanded} /> Service Record
        {/* Amber count surfaces a record even while the section is collapsed. */}
        {offenseCount > 0 && <OffenseCountBadge count={offenseCount} className="ml-0.5" />}
      </button>
      <button
        type="button" onClick={onToggleDoc201} aria-expanded={docExpanded}
        className={`inline-flex items-center gap-1 hover:text-gray-800 ${TAP_ALWAYS}`}
      >
        <Caret open={docExpanded} /> Expired 201 Files
        {/* Red + amber counts surface lapsed / soon-to-lapse docs even while
            the section is collapsed. */}
        <Doc201ExpiredCountBadge count={doc201ExpiredCount} className="ml-0.5" />
        <Doc201ExpiringCountBadge count={doc201ExpiringCount} className="ml-0.5" />
      </button>
    </div>
  )
}

function OnDutyCard({
  g, isAdmin, showDetachment, arrivalSoundoff, openMovement, openRequest, openContacts, bulkSignal,
}: {
  g: GuardRow
  isAdmin: boolean
  showDetachment: boolean
  arrivalSoundoff: boolean
  openMovement: (g: GuardRow) => void
  openRequest: (g: GuardRow) => void
  openContacts: (g: GuardRow) => void
  bulkSignal: CardBulkSignal
}) {
  const canFileMovements = useCanFileMovements()
  const [expanded, setExpanded] = useState(false)
  const [srExpanded, setSrExpanded] = useState(false)
  const [docExpanded, setDocExpanded] = useState(false)
  useEffect(() => {
    if (bulkSignal.nonce === 0) return
    setExpanded(bulkSignal.open)
    setSrExpanded(bulkSignal.open)
    setDocExpanded(bulkSignal.open)
  }, [bulkSignal.nonce, bulkSignal.open])
  return (
    <CardShell>
      <NameLink g={g} isAdmin={isAdmin} />
      <div>
        <StatusBadge
          status={g.effectiveStatus ?? g.status}
          sourceMovementType={g.effectiveSourceLeaveType}
          onClick={canFileMovements ? () => openMovement(g) : undefined}
          flagged={g.hasFlaggedMovement}
          noticeSequence={g.awol_notice_sequence}
        />
        <StatusExtras g={g} />
      </div>
      <CardFields>
        {arrivalSoundoff && g.arrival && (
          <CardField label="Sound-off"><ArrivalCell arrival={g.arrival} guardName={g.fullName} /></CardField>
        )}
        {showDetachment && <CardField label="Detachment">{g.detachmentName ?? '—'}</CardField>}
        <CardField label="Contact"><ContactCell g={g} openContacts={openContacts} /></CardField>
        {/* City is a quick at-a-glance locator on the collapsed card; once
            Personal Details is expanded it's dropped in favour of the full
            Address (which already contains the city). */}
        {!expanded && <CardField label="City">{g.city ?? '—'}</CardField>}
        {arrivalSoundoff && <CardField label="Remarks"><RemarksCell g={g} fullWidth /></CardField>}
        {expanded && <PersonalDetailFields g={g} />}
        {srExpanded && <ServiceRecordFields g={g} />}
      </CardFields>
      {docExpanded && <Doc201ExpiredCardSection g={g} />}
      <CardExpanders
        expanded={expanded} srExpanded={srExpanded} docExpanded={docExpanded}
        offenseCount={g.offenseCount} doc201ExpiredCount={g.doc201Expired.length}
        doc201ExpiringCount={g.doc201Expiring.length}
        onTogglePersonal={() => setExpanded((v) => !v)}
        onToggleService={() => setSrExpanded((v) => !v)}
        onToggleDoc201={() => setDocExpanded((v) => !v)}
      />
      <CardActions>
        <GuardRowActions
          g={g} section="on_duty" isAdmin={isAdmin} canFileMovement
          onFileMovement={openMovement} onFileRequest={openRequest}
        />
      </CardActions>
    </CardShell>
  )
}

function OnLeaveCard({
  g, isAdmin, showDetachment, today, openMovement, openRequest, openContacts, open3rdDay, bulkSignal,
}: {
  g: GuardRow
  isAdmin: boolean
  showDetachment: boolean
  today: string
  openMovement: (g: GuardRow) => void
  openRequest: (g: GuardRow) => void
  openContacts: (g: GuardRow) => void
  open3rdDay: (g: GuardRow) => void
  bulkSignal: CardBulkSignal
}) {
  const canFileMovements = useCanFileMovements()
  const needs3rd = THIRD_DAY_UPDATE_STATUSES.has(g.status)
  const [expanded, setExpanded] = useState(false)
  const [srExpanded, setSrExpanded] = useState(false)
  const [docExpanded, setDocExpanded] = useState(false)
  useEffect(() => {
    if (bulkSignal.nonce === 0) return
    setExpanded(bulkSignal.open)
    setSrExpanded(bulkSignal.open)
    setDocExpanded(bulkSignal.open)
  }, [bulkSignal.nonce, bulkSignal.open])
  return (
    <CardShell>
      <NameLink g={g} isAdmin={isAdmin} />
      <div>
        <StatusBadge
          status={g.effectiveStatus ?? g.status}
          sourceMovementType={g.effectiveSourceLeaveType}
          onClick={canFileMovements ? () => openMovement(g) : undefined}
          flagged={g.hasFlaggedMovement}
          noticeSequence={g.awol_notice_sequence}
        />
        <StatusExtras g={g} />
      </div>
      <CardFields>
        {showDetachment && <CardField label="Detachment">{g.detachmentName ?? '—'}</CardField>}
        <CardField label="Period">
          {g.startDate
            ? formatPeriod(g.startDate, g.endDate)
            : g.outSince ? outSinceLabel(g.outSince, today) : '—'}
        </CardField>
        <CardField label="Reason">{g.reason ?? '—'}</CardField>
        {needs3rd && <CardField label="Days Due"><DaysDueCell g={g} today={today} /></CardField>}
        <CardField label="Contact"><ContactCell g={g} openContacts={openContacts} /></CardField>
        {!expanded && <CardField label="City">{g.city ?? '—'}</CardField>}
        <CardField label="Remarks"><RemarksCell g={g} fullWidth /></CardField>
        {expanded && <PersonalDetailFields g={g} />}
        {srExpanded && <ServiceRecordFields g={g} />}
      </CardFields>
      {docExpanded && <Doc201ExpiredCardSection g={g} />}
      <CardExpanders
        expanded={expanded} srExpanded={srExpanded} docExpanded={docExpanded}
        offenseCount={g.offenseCount} doc201ExpiredCount={g.doc201Expired.length}
        doc201ExpiringCount={g.doc201Expiring.length}
        onTogglePersonal={() => setExpanded((v) => !v)}
        onToggleService={() => setSrExpanded((v) => !v)}
        onToggleDoc201={() => setDocExpanded((v) => !v)}
      />
      <CardActions>
        {needs3rd && (
          <button
            type="button"
            onClick={() => open3rdDay(g)}
            className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium text-white bg-purple-600 hover:bg-purple-700 ${TAP_ALWAYS}`}
          >
            + 3rd Day Update
          </button>
        )}
        <GuardRowActions
          g={g} section="on_leave" isAdmin={isAdmin} canFileMovement
          onFileMovement={openMovement} onFileRequest={openRequest}
        />
      </CardActions>
    </CardShell>
  )
}

function OutCard({
  g, isAdmin, showDetachment, showMovement, openMovement, openRequest, openContacts, bulkSignal,
}: {
  g: GuardRow
  isAdmin: boolean
  showDetachment: boolean
  showMovement: boolean
  openMovement: (g: GuardRow) => void
  openRequest: (g: GuardRow) => void
  openContacts: (g: GuardRow) => void
  bulkSignal: CardBulkSignal
}) {
  const canFileMovements = useCanFileMovements()
  const [expanded, setExpanded] = useState(false)
  const [srExpanded, setSrExpanded] = useState(false)
  const [docExpanded, setDocExpanded] = useState(false)
  useEffect(() => {
    if (bulkSignal.nonce === 0) return
    setExpanded(bulkSignal.open)
    setSrExpanded(bulkSignal.open)
    setDocExpanded(bulkSignal.open)
  }, [bulkSignal.nonce, bulkSignal.open])
  return (
    <CardShell>
      <NameLink g={g} isAdmin={isAdmin} />
      <div>
        <StatusBadge
          status={g.effectiveStatus ?? g.status}
          sourceMovementType={g.effectiveSourceLeaveType}
          onClick={showMovement && canFileMovements ? () => openMovement(g) : undefined}
          flagged={g.hasFlaggedMovement}
          noticeSequence={g.awol_notice_sequence}
        />
        <StatusExtras g={g} />
      </div>
      <CardFields>
        {showDetachment && <CardField label="Detachment">{g.detachmentName ?? '—'}</CardField>}
        <CardField label="Start">{g.startDate ?? '—'}</CardField>
        <CardField label="Reason">{g.reason ?? '—'}</CardField>
        <CardField label="Contact"><ContactCell g={g} openContacts={openContacts} /></CardField>
        {!expanded && <CardField label="City">{g.city ?? '—'}</CardField>}
        <CardField label="Remarks"><RemarksCell g={g} fullWidth /></CardField>
        {expanded && <PersonalDetailFields g={g} />}
        {srExpanded && <ServiceRecordFields g={g} />}
      </CardFields>
      {docExpanded && <Doc201ExpiredCardSection g={g} />}
      <CardExpanders
        expanded={expanded} srExpanded={srExpanded} docExpanded={docExpanded}
        offenseCount={g.offenseCount} doc201ExpiredCount={g.doc201Expired.length}
        doc201ExpiringCount={g.doc201Expiring.length}
        onTogglePersonal={() => setExpanded((v) => !v)}
        onToggleService={() => setSrExpanded((v) => !v)}
        onToggleDoc201={() => setDocExpanded((v) => !v)}
      />
      <CardActions>
        <GuardRowActions
          g={g} section="out" isAdmin={isAdmin} canFileMovement={showMovement}
          onFileMovement={openMovement} onFileRequest={openRequest}
        />
      </CardActions>
    </CardShell>
  )
}

// Empty-state used by the mobile card lists (mirrors the table's empty row).
function CardsEmpty({ message }: { message: string }) {
  return <div className="rounded-lg border border-dashed border-gray-200 bg-white px-4 py-6 text-center text-gray-500">{message}</div>
}

// Standalone "Sound-off" column cell for the On Duty table — the Arrival
// Sound-off pill + relayed Record-Arrival action, lifted out of the Status
// column so it reads as its own column. Falls back to a muted dash for guards
// with no open/derived arrival obligation.
function ArrivalSoundoffCell({ g }: { g: GuardRow }) {
  return (
    <td className="px-4 py-1.5">
      {g.arrival
        ? <ArrivalCell arrival={g.arrival} guardName={g.fullName} compact />
        : <span className="text-gray-400">—</span>}
    </td>
  )
}

// Arrival-sound-off urgency rank for the sortable "Sound-off" column. Lower =
// more urgent: overdue → pending → confirmed/recorded → no obligation.
function arrivalRank(g: GuardRow): number {
  switch (g.arrival?.status.state) {
    case 'overdue':   return 0
    case 'pending':   return 1
    case 'confirmed': return 2
    default:          return 3
  }
}

// True when a guard still OWES an arrival sound-off (pending or overdue) — the
// set surfaced by the section-header badge and the "needs arrival" filter.
export function arrivalNeedsSoundoff(g: GuardRow): boolean {
  const s = g.arrival?.status.state
  return s === 'pending' || s === 'overdue'
}

// Expired-201 urgency rank for the sortable "Expired 201 Files" column. Same
// convention as arrivalRank — lower = more urgent — so the first (asc) click
// puts the guards with the most lapsed docs on top. Ties break on total days
// overdue, so between two guards with one expired doc each the longer lapse
// leads.
function doc201ExpiredRank(g: GuardRow): number {
  const count = g.doc201Expired.length
  if (count === 0) return 0
  const totalDays = g.doc201Expired.reduce((n, d) => n + d.daysOverdue, 0)
  // Negative so more/older expiries sort first; the day-total is scaled down
  // far below 1 so it only ever breaks ties within the same count.
  return -(count + Math.min(totalDays / 100_000, 0.9))
}

// True when a guard has at least one lapsed 201 doc — the set surfaced by the
// red "Expired 201 (N)" filter pill on every section.
export function hasExpiredDoc201(g: GuardRow): boolean {
  return g.doc201Expired.length > 0
}

// True when a guard has at least one 201 doc expiring within 30 days — the set
// surfaced by the amber "Expiring soon (N)" filter pill on every section. A
// guard can satisfy both this and hasExpiredDoc201; the two pills are mutually
// exclusive at the UI level (see Doc201PillGroup) precisely because the
// intersection is not a useful chase set.
export function hasExpiringDoc201(g: GuardRow): boolean {
  return g.doc201Expiring.length > 0
}

// Details-toggle preference per section. Desktop default = expanded,
// mobile (≤640px) default = collapsed; explicit user choice (stored in
// localStorage) wins over both defaults. Mirrors the useCollapsedState
// pattern in CollapsibleSection.tsx so the two preferences stay in sync.
const SHOW_DETAILS_KEY = 'eaglewatch.roster.showDetails.v1.'

function useShowDetails(id: 'on-duty' | 'on-leave' | 'out'): [boolean, (next: boolean) => void] {
  const [showDetails, setShowDetails] = useState(true)
  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(SHOW_DETAILS_KEY + id)
      if (stored === '1') { setShowDetails(true); return }
      if (stored === '0') { setShowDetails(false); return }
      if (window.matchMedia('(max-width: 640px)').matches) setShowDetails(false)
    } catch {
      // localStorage / matchMedia unavailable — desktop default is fine.
    }
  }, [id])
  function update(next: boolean) {
    setShowDetails(next)
    try { window.localStorage.setItem(SHOW_DETAILS_KEY + id, next ? '1' : '0') } catch {}
  }
  return [showDetails, update]
}

function DetailsToggle({
  showDetails, setShowDetails,
}: {
  showDetails: boolean
  setShowDetails: (next: boolean) => void
}) {
  return (
    // Toggles the 5 desktop "details" columns. Only rendered in table view
    // (the card view has its own per-card expand), gated by the section.
    <button
      type="button"
      onClick={() => setShowDetails(!showDetails)}
      aria-expanded={showDetails}
      className={`inline-flex items-center gap-1 text-xs font-medium text-gray-500 hover:text-gray-800 ${TAP_ALWAYS}`}
    >
      <Caret open={showDetails} /> Personal Details
      <span className="ml-1 font-normal text-gray-400">(Contact, City, Height, Age, Education)</span>
    </button>
  )
}

// ── Service Record toggle (second, independent toggle parallel to Personal Details) ──

const SERVICE_RECORD_KEY = 'eaglewatch.roster.serviceRecord.v1.'

/** Persisted collapsed/expanded state for the Service Record toggle per section.
 *  Default = collapsed (secondary info; users opt-in). Independent of Personal Details. */
function useServiceRecord(id: 'on-duty' | 'on-leave' | 'out'): [boolean, (next: boolean) => void] {
  const [show, setShow] = useState(false) // default collapsed
  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(SERVICE_RECORD_KEY + id)
      if (stored === '1') setShow(true)
      else if (stored === '0') setShow(false)
    } catch {
      // localStorage unavailable — collapsed default is fine.
    }
  }, [id])
  function update(next: boolean) {
    setShow(next)
    try { window.localStorage.setItem(SERVICE_RECORD_KEY + id, next ? '1' : '0') } catch {}
  }
  return [show, update]
}

function ServiceRecordToggle({
  show, setShow,
}: {
  show: boolean
  setShow: (next: boolean) => void
}) {
  return (
    <button
      type="button"
      onClick={() => setShow(!show)}
      aria-expanded={show}
      className={`inline-flex items-center gap-1 text-xs font-medium text-gray-500 hover:text-gray-800 ${TAP_ALWAYS}`}
    >
      <Caret open={show} /> Service Record
      <span className="ml-1 font-normal text-gray-400">(Offenses, Warnings, EW Tenure, Detachment Tenure)</span>
    </button>
  )
}

// ── Expired 201 Files toggle (third toggle, after Service Record) ──

const DOC201_EXPIRED_TOGGLE_KEY = 'eaglewatch.roster.doc201Expired.v1.'

/** Persisted collapsed/expanded state for the Expired 201 Files toggle per
 *  section. Default = collapsed (mirrors Service Record). */
function useDoc201Expired(id: 'on-duty' | 'on-leave' | 'out'): [boolean, (next: boolean) => void] {
  const [show, setShow] = useState(false) // default collapsed
  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(DOC201_EXPIRED_TOGGLE_KEY + id)
      if (stored === '1') setShow(true)
      else if (stored === '0') setShow(false)
    } catch {
      // localStorage unavailable — collapsed default is fine.
    }
  }, [id])
  function update(next: boolean) {
    setShow(next)
    try { window.localStorage.setItem(DOC201_EXPIRED_TOGGLE_KEY + id, next ? '1' : '0') } catch {}
  }
  return [show, update]
}

function Doc201ExpiredToggle({
  show, setShow, count, expiringCount,
}: {
  show: boolean
  setShow: (next: boolean) => void
  /** Total expired docs across the section's guards — red badge so lapsed
   *  files are visible while the column group stays collapsed. */
  count: number
  /** Total docs expiring within 30 days — amber badge, same rationale. */
  expiringCount: number
}) {
  return (
    <button
      type="button"
      onClick={() => setShow(!show)}
      aria-expanded={show}
      className={`inline-flex items-center gap-1 text-xs font-medium text-gray-500 hover:text-gray-800 ${TAP_ALWAYS}`}
    >
      <Caret open={show} /> Expired 201 Files
      <Doc201ExpiredCountBadge count={count} className="ml-0.5" />
      <Doc201ExpiringCountBadge count={expiringCount} className="ml-0.5" />
    </button>
  )
}

/**
 * Red "Expired 201 (N)" filter pill above a section's table — shows only the
 * guards carrying at least one lapsed 201 doc. N counts GUARDS, not docs (the
 * toggle badge next to the column already counts docs). Mirrors the amber
 * "Arrivals due" pill on the On Duty table: same pill geometry, aria-pressed
 * toggle, and active/idle colour treatment.
 */
function Doc201ExpiredFilterPill({
  active, setActive, count,
}: {
  active: boolean
  setActive: (next: boolean) => void
  count: number
}) {
  return (
    <button
      type="button"
      onClick={() => setActive(!active)}
      aria-pressed={active}
      className={`inline-flex ${TAP_ALWAYS} items-center gap-1.5 rounded-full px-3 py-1.5 md:px-2.5 md:py-1 text-xs font-medium border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500 focus-visible:ring-offset-2 ${
        active
          ? 'bg-red-600 text-white border-red-600'
          : 'bg-red-50 text-red-800 border-red-300 hover:bg-red-100'
      }`}
      title={active ? 'Show all guards in this section' : 'Show only guards with an expired 201 file'}
    >
      <TriangleAlert className="h-3.5 w-3.5" aria-hidden />
      {active ? 'Showing expired 201' : 'Expired 201'} ({count})
    </button>
  )
}

/**
 * Amber "Expiring soon (N)" filter pill — the pre-emptive counterpart to the
 * red expired pill. N counts GUARDS (the column toggle badges count docs).
 * Same geometry / aria-pressed treatment as its red sibling.
 */
function Doc201ExpiringFilterPill({
  active, setActive, count,
}: {
  active: boolean
  setActive: (next: boolean) => void
  count: number
}) {
  return (
    <button
      type="button"
      onClick={() => setActive(!active)}
      aria-pressed={active}
      className={`inline-flex ${TAP_ALWAYS} items-center gap-1.5 rounded-full px-3 py-1.5 md:px-2.5 md:py-1 text-xs font-medium border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 focus-visible:ring-offset-2 ${
        active
          ? 'bg-amber-600 text-white border-amber-600'
          : 'bg-amber-50 text-amber-800 border-amber-300 hover:bg-amber-100'
      }`}
      title={active ? 'Show all guards in this section' : 'Show only guards with a 201 file expiring within 30 days'}
    >
      <Hourglass className="h-3.5 w-3.5" aria-hidden />
      {active ? 'Showing expiring soon' : 'Expiring soon'} ({count})
    </button>
  )
}

// Re-exported so RosterSections' own consumers (the three section components
// below) can name the mode without importing it separately from
// doc201-lines.ts; the type itself lives there so the pure nextDoc201Mode
// helper doesn't have to import from this 'use client' component module.
export type { Doc201FilterMode }

/**
 * The two 201 filter pills as a mutually-exclusive pair. Enabling one disables
 * the other: every other roster filter ANDs, but "expired AND expiring"
 * resolves to guards carrying both — excluding everyone with only one — which
 * is not a chase set anyone wants. Each pill renders when it would match
 * something, OR it is the currently active filter — see shouldShowFilterPill
 * for why a zero-count pill must stay visible while it's applied. Both auto-
 * open the column group, otherwise the filtered rows give no hint WHICH docs
 * are involved.
 */
function Doc201PillGroup({
  mode, setMode, expiredCount, expiringCount, revealColumn,
}: {
  mode: Doc201FilterMode
  setMode: (next: Doc201FilterMode) => void
  expiredCount: number
  expiringCount: number
  revealColumn: () => void
}) {
  const pick = (next: Exclude<Doc201FilterMode, 'none'>) => {
    const resolved = nextDoc201Mode(mode, next)
    setMode(resolved)
    if (resolved !== 'none') revealColumn()
  }
  return (
    <>
      {shouldShowFilterPill(expiredCount, mode === 'expired') && (
        <Doc201ExpiredFilterPill
          active={mode === 'expired'} setActive={() => pick('expired')} count={expiredCount}
        />
      )}
      {shouldShowFilterPill(expiringCount, mode === 'expiring') && (
        <Doc201ExpiringFilterPill
          active={mode === 'expiring'} setActive={() => pick('expiring')} count={expiringCount}
        />
      )}
    </>
  )
}

/** Row predicate for the active 201 filter mode. */
export function doc201FilterPredicate(mode: Doc201FilterMode): (g: GuardRow) => boolean {
  if (mode === 'expired') return hasExpiredDoc201
  if (mode === 'expiring') return hasExpiringDoc201
  return () => true
}

// ── Bulk expand/collapse for the hidden field sections ──
// Card view: a nonce-bumping signal that every card watches via useEffect to
// open/close its Personal Details + Service Record + Expired 201 Files
// expanders at once.
// (nonce 0 = initial, ignored so cards keep their own default-collapsed state.)
export type CardBulkSignal = { open: boolean; nonce: number }

/** Card-view "Expand all / Collapse all" — opens/closes every card's hidden
 *  sections (Personal Details + Service Record + Expired 201 Files) at once. */
function CardBulkControls({ onExpandAll, onCollapseAll }: { onExpandAll: () => void; onCollapseAll: () => void }) {
  // whitespace-nowrap: at 390px "Expand all" / "Collapse all" were breaking
  // across two lines each. min-h on touch keeps them tappable now that they sit
  // on their own row under the filter pills.
  return (
    <div className="flex items-center gap-3 md:gap-2">
      <button type="button" onClick={onExpandAll} className={`inline-flex items-center gap-1 whitespace-nowrap text-xs font-medium text-gray-500 hover:text-gray-800 ${TAP_ALWAYS}`}><Caret open={true} /> Expand all</button>
      <span className="text-gray-300" aria-hidden>·</span>
      <button type="button" onClick={onCollapseAll} className={`inline-flex items-center gap-1 whitespace-nowrap text-xs font-medium text-gray-500 hover:text-gray-800 ${TAP_ALWAYS}`}><Caret open={false} /> Collapse all</button>
    </div>
  )
}

/** Table-view "Show all / Hide all" — toggles the Personal Details, Service
 *  Record, and Expired 201 Files column groups together. `allShown` = all
 *  three currently open. */
function TableBulkToggle({ allShown, onSetAll }: { allShown: boolean; onSetAll: (open: boolean) => void }) {
  return (
    <button
      type="button"
      onClick={() => onSetAll(!allShown)}
      aria-expanded={allShown}
      className={`inline-flex items-center gap-1 text-xs font-medium text-gray-600 hover:text-gray-900 ${TAP_ALWAYS}`}
      title={allShown ? 'Hide Personal Details + Service Record + Expired 201 Files' : 'Show Personal Details + Service Record + Expired 201 Files'}
    >
      <Caret open={allShown} /> {allShown ? 'Hide all' : 'Show all'}
    </button>
  )
}

function ServiceRecordHeaderCols({ state, toggle }: { state: SortState; toggle: (k: string) => void }) {
  return (
    <>
      <th className={`px-4 py-2 text-left text-xs font-semibold uppercase tracking-wide text-gray-600 ${COL_OFFENSES}`}>Offenses</th>
      <th className={`px-4 py-2 text-left text-xs font-semibold uppercase tracking-wide text-gray-600 ${COL_EW_TENURE}`}>EW Tenure</th>
      <th className={`px-4 py-2 text-left text-xs font-semibold uppercase tracking-wide text-gray-600 ${COL_DET_TENURE}`}>Det. Tenure</th>
    </>
  )
}

function ServiceRecordBodyCols({ g }: { g: GuardRow }) {
  const detTenure = g.detachmentTenureLabel
    ? (g.detachmentTenureEstimated ? `~${g.detachmentTenureLabel}` : g.detachmentTenureLabel)
    : null
  const warningsSuffix = g.warningCount > 0
    ? <span className="ml-1 text-gray-400">· {g.warningCount}w</span>
    : null
  return (
    <>
      <td className={`px-4 py-1.5 text-gray-600 text-xs ${COL_OFFENSES}`}>
        {g.offenseCount > 0 ? (
          <details className="inline-block">
            <summary className="cursor-pointer hover:underline list-none whitespace-nowrap">
              <OffenseCountBadge count={g.offenseCount} /> <span className="text-xs text-gray-400">▾</span>{warningsSuffix}
            </summary>
            <div className="relative z-10 mt-1 bg-white border border-gray-200 rounded px-2 py-1.5 shadow-sm text-xs text-gray-800 whitespace-normal max-w-xs space-y-0.5">
              {g.offenses.map((o, i) => (
                <div key={i}>{formatOffenseLine(i + 1, o)}</div>
              ))}
            </div>
          </details>
        ) : (
          <span className="whitespace-nowrap">0{warningsSuffix}</span>
        )}
      </td>
      <td className="px-4 py-1.5 text-gray-600 whitespace-nowrap text-xs">
        {g.ewTenureLabel ?? '—'}
      </td>
      <td className="px-4 py-1.5 text-gray-600 whitespace-nowrap text-xs">
        {detTenure ? (
          <span
            title={g.detachmentTenureEstimated ? 'Estimated from hire date (no exact arrival record)' : undefined}
          >
            {detTenure}
            {g.detachmentSinceLabel && (
              <span className="block text-[10px] text-gray-400">since {g.detachmentSinceLabel}</span>
            )}
          </span>
        ) : (
          g.detachmentSinceLabel
            ? <span className="text-[10px] text-gray-400">since {g.detachmentSinceLabel}</span>
            : '—'
        )}
      </td>
    </>
  )
}

/** Service Record fields for a card — Offenses, Warnings, EW + Detachment
 *  tenure. Bare <dt>/<dd> pairs so they share the card's aligned <CardFields>
 *  grid; the toggle lives in the shared <CardExpanders> footer. */
function ServiceRecordFields({ g }: { g: GuardRow }) {
  const detTenure = g.detachmentTenureLabel
    ? (g.detachmentTenureEstimated ? `~${g.detachmentTenureLabel}` : g.detachmentTenureLabel)
    : null
  return (
    <>
      <CardField label={`Offenses${g.offenseCount > 0 ? ` (${g.offenseCount})` : ''}`}>
        {g.offenses.length > 0 ? (
          <span className="block space-y-0.5">
            {g.offenses.map((o, i) => (
              <span key={i} className="block text-xs">{formatOffenseLine(i + 1, o)}</span>
            ))}
          </span>
        ) : (
          <span className="text-gray-400">No offenses</span>
        )}
      </CardField>
      <CardField label="Warnings">{g.warningCount}</CardField>
      <CardField label="EW Tenure">{g.ewTenureLabel ?? '—'}</CardField>
      {detTenure ? (
        <CardField label="Det. Tenure">
          <span title={g.detachmentTenureEstimated ? 'Estimated from hire date' : undefined}>
            {detTenure}
            {g.detachmentSinceLabel && (
              <span className="block text-[10px] text-gray-400">since {g.detachmentSinceLabel}</span>
            )}
          </span>
        </CardField>
      ) : (
        <CardField label="Det. Since">{g.detachmentSinceLabel ?? '—'}</CardField>
      )}
    </>
  )
}

// Expired 201 Files column (third toggleable group, after Service Record).
// TWO sort modes share this header: the label sorts by expired-doc urgency
// rank (doc201ExpiredRank — most/oldest lapses first), and the ⏳ button sorts
// by soonest upcoming expiry (doc201SoonestDays) for pre-emptive chasing.
// They are separate sort keys rather than a third state on useTableSort, which
// is shared infrastructure.
function Doc201ExpiredHeaderCol({ state, toggle }: { state: SortState; toggle: (k: string) => void }) {
  const soonestActive = state?.key === 'doc201Soonest'
  return (
    <th className={`px-4 py-2 text-left ${COL_DOC201_EXPIRED}`}>
      <span className="inline-flex items-center gap-1.5">
        <SortLabelButton sortKey="doc201Expired" label="Expired 201 Files" state={state} onToggle={toggle} />
        <button
          type="button"
          onClick={() => toggle('doc201Soonest')}
          title="Sort by soonest upcoming expiry"
          aria-label="Sort by soonest upcoming expiry"
          className={`inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[10px] hover:bg-gray-100 hover:text-gray-900 ${TAP_ALWAYS} ${soonestActive ? 'bg-gray-100 text-gray-900 font-bold' : 'text-gray-400'}`}
        >
          <Clock className="h-2.5 w-2.5" aria-hidden />
          <span className="tabular-nums">{sortIndicator(state, 'doc201Soonest')}</span>
        </button>
      </span>
    </th>
  )
}

// Per-doc tones. Red for lapsed docs, darkened at a year-plus so a long-dead
// clearance stands out from one that lapsed last month; amber for docs still
// inside the 30-day expiring-soon window.
const DOC201_LINE_TONE = {
  expired: { line: 'text-red-700 hover:text-red-900', detail: 'text-red-500' },
  severe: { line: 'text-red-900 hover:text-red-950', detail: 'text-red-700' },
  expiring: { line: 'text-amber-700 hover:text-amber-900', detail: 'text-amber-600' },
} as const

/**
 * One doc line — "NBI — Mar 3, 2026 · 142d overdue" — deep-linked into the 201
 * Files tab pre-filtered to this guard and the matching view (same URL shape as
 * the name-cell Doc201Chip, via the shared doc201TabHref). Shared by the
 * desktop column and the mobile card so the two views can't drift.
 */
function Doc201Line({
  g, tab, tone, docLabel, expiryLabel, detail, nowrap = false,
}: {
  g: GuardRow
  tab: 'expired' | 'expiring'
  tone: keyof typeof DOC201_LINE_TONE
  docLabel: string
  expiryLabel: string
  /** Trailing "142d overdue" / "in 12d" phrase. */
  detail: string
  /** Desktop column keeps each line on one line; the card wraps. */
  nowrap?: boolean
}) {
  const t = DOC201_LINE_TONE[tone]
  return (
    <Link
      href={doc201TabHref(g, tab)}
      onClick={(e) => e.stopPropagation()}
      title={`${docLabel} ${tab === 'expired' ? 'expired' : 'expires'} ${expiryLabel} — open the 201 Files tab`}
      // tap-ok: adjacent lines lead to the SAME destination (this guard's 201
      // tab), so a near-miss tap between them is harmless — full 44px per
      // line would balloon this dense multi-doc list. py-1 already widens
      // each line's tap band on touch.
      className={`block font-medium hover:underline py-1 -my-0.5 md:py-0 md:my-0 touch-manipulation ${nowrap ? 'whitespace-nowrap' : ''} ${t.line}`}
    >
      {docLabel} <span className={`font-normal ${t.detail}`}>— {expiryLabel} · {detail}</span>
    </Link>
  )
}

/** The table's one doc line: the worst on file (first expired, else first expiring, else pending). */
function Doc201WorstLine({ g }: { g: GuardRow }) {
  const expired = g.doc201Expired[0]
  if (expired) {
    return (
      <Doc201Line
        g={g} tab="expired" nowrap
        tone={isDoc201SevereOverdue(expired.daysOverdue) ? 'severe' : 'expired'}
        docLabel={DOC201_GRID_SHORT_LABELS[expired.key]} expiryLabel={expired.expiryLabel} detail={expired.overdueLabel}
      />
    )
  }
  const expiring = g.doc201Expiring[0]
  if (expiring) {
    return (
      <Doc201Line
        g={g} tab="expiring" nowrap tone="expiring"
        docLabel={DOC201_GRID_SHORT_LABELS[expiring.key]} expiryLabel={expiring.expiryLabel} detail={expiring.dueLabel}
      />
    )
  }
  return (
    <span className="block text-[11px] text-gray-400 whitespace-nowrap">
      {DOC201_GRID_SHORT_LABELS[g.doc201Pending[0]]} — renewal pending
    </span>
  )
}

/** At most two lines, so the row stays short: the worst doc, then "+N more" (or "all N docs") opening
 *  the full list. The card view lists every doc. */
function Doc201ExpiredBodyCol({ g }: { g: GuardRow }) {
  const listed = g.doc201Expired.length + g.doc201Expiring.length + g.doc201Pending.length
  return (
    <td className={`px-4 py-1.5 text-xs ${COL_DOC201_EXPIRED}`}>
      {/* The popover is offered even on the "—" cell: a clean dash means either "all fine" or "nothing on
          file", and it is the only place on the roster that tells them apart. It collision-detects and is
          portalled outside the scroller, so no anchor is needed here or at the card mount point below. */}
      {listed === 0 ? (
        <span className="flex items-center gap-2">
          <span className="text-gray-400">—</span>
          <Doc201SlotsPopover g={g} />
        </span>
      ) : (
        <>
          <Doc201WorstLine g={g} />
          <span className="block">
            <Doc201SlotsPopover g={g} triggerLabel={listed > 1 ? `+${listed - 1} more` : undefined} />
          </span>
        </>
      )}
    </td>
  )
}

/**
 * Card row for ONE doc — label left, expiry + overdue/due phrase right —
 * matching the 201 Files tab's phone card. The whole row is the deep link.
 *
 * The inline "NBI — Mar 3, 2026 · 142d overdue" form this replaces on cards is
 * kept for the DESKTOP column (Doc201Line, nowrap), where a fixed-width cell
 * and one line per doc is the right shape.
 */
function Doc201LineRow({
  g, tab, tone, docLabel, expiryLabel, detail,
}: {
  g: GuardRow
  tab: 'expired' | 'expiring'
  tone: keyof typeof DOC201_LINE_TONE
  docLabel: string
  expiryLabel: string
  detail: string
}) {
  const t = DOC201_LINE_TONE[tone]
  return (
    <Link
      href={doc201TabHref(g, tab)}
      onClick={(e) => e.stopPropagation()}
      title={`${docLabel} ${tab === 'expired' ? 'expired' : 'expires'} ${expiryLabel} — open the 201 Files tab`}
      className={`flex items-center justify-between gap-3 py-1 hover:underline ${TAP_ALWAYS} ${t.line}`}
    >
      <span className="shrink-0 text-[11px] font-semibold uppercase tracking-wide">{docLabel}</span>
      <span className="flex flex-col items-end leading-tight text-right">
        <span className="font-medium tabular-nums">{expiryLabel}</span>
        <span className={`text-[11px] font-normal ${t.detail}`}>{detail}</span>
      </span>
    </Link>
  )
}

/** Row-per-doc body for the mobile cards (worst first, same order as the
 *  inline desktop list): red expired, amber expiring-soon, grey pending. */
function Doc201LineRows({ g }: { g: GuardRow }) {
  return (
    <div className="divide-y divide-gray-100 border-t border-gray-100">
      {g.doc201Expired.map((d) => (
        <Doc201LineRow
          key={`x${d.key}`} g={g} tab="expired"
          tone={isDoc201SevereOverdue(d.daysOverdue) ? 'severe' : 'expired'}
          docLabel={DOC201_GRID_SHORT_LABELS[d.key]} expiryLabel={d.expiryLabel} detail={d.overdueLabel}
        />
      ))}
      {g.doc201Expiring.map((d) => (
        <Doc201LineRow
          key={`s${d.key}`} g={g} tab="expiring" tone="expiring"
          docLabel={DOC201_GRID_SHORT_LABELS[d.key]} expiryLabel={d.expiryLabel} detail={d.dueLabel}
        />
      ))}
      {g.doc201Pending.map((key) => (
        <div key={key} className="flex min-h-[40px] items-center justify-between gap-3 py-1 text-gray-400">
          <span className="shrink-0 text-[11px] font-semibold uppercase tracking-wide">{DOC201_GRID_SHORT_LABELS[key]}</span>
          <span className="text-[11px]">renewal pending</span>
        </div>
      ))}
    </div>
  )
}

/**
 * Expired 201 Files section for a card. Rendered as its own FULL-WIDTH block
 * below <CardFields>, not as a field inside it: the aligned label/value grid
 * leaves the value column ~200px on a 390px phone, which is not enough for a
 * date + "142d overdue" beside a doc label. The toggle lives in the shared
 * <CardExpanders> footer.
 */
function Doc201ExpiredCardSection({ g }: { g: GuardRow }) {
  const expired = g.doc201Expired.length
  const expiring = g.doc201Expiring.length
  const pending = g.doc201Pending.length
  // "Expired 201 (2)" / "(2 + 1 soon)" — the count suffix has to name both
  // groups now that amber lines share the field.
  const suffix = expired > 0 && expiring > 0
    ? ` (${expired} + ${expiring} soon)`
    : expired > 0
      ? ` (${expired})`
      : expiring > 0
        ? ` (${expiring} soon)`
        : ''
  return (
    <div className="space-y-1">
      <div className="text-[11px] font-semibold uppercase tracking-wide text-gray-400">
        {`Expired 201${suffix}`}
      </div>
      {expired > 0 || expiring > 0 || pending > 0
        ? <Doc201LineRows g={g} />
        : <span className="block text-sm text-gray-400">None</span>}
      <div className="pt-0.5"><Doc201SlotsPopover g={g} /></div>
    </div>
  )
}

// SortLabelButton (the clickable label + ↑/↓ indicator shared by SortableTh's
// ~15 columns AND Doc201ExpiredHeaderCol's urgency-rank button) now lives in
// `@/components/tables/SortLabelButton` — the 201 Files tab reuses it, so the
// two surfaces render byte-identical headers. The ⏳ soonest-expiry button
// next to it is a genuinely different pattern (icon-only, its own
// active-state styling) and stays bespoke.

// Tri-state sortable column header. Click cycles asc → desc → idle.
function SortableTh({
  sortKey, label, state, onToggle, className = '', textAlign = 'left',
}: {
  sortKey: string
  label: string
  state: SortState
  onToggle: (k: string) => void
  className?: string
  textAlign?: 'left' | 'right'
}) {
  return (
    <th className={`px-4 py-2 text-${textAlign} ${className}`}>
      <SortLabelButton sortKey={sortKey} label={label} state={state} onToggle={onToggle} />
    </th>
  )
}

// Shared getters for the columns common to every guard table.
function commonGetters(): SortGetters<GuardRow> {
  return {
    status: (g) => g.effectiveStatus ?? g.status,
    name: (g) => g.fullName,
    detachment: (g) => g.detachmentName ?? '',
    position: (g) => g.roleLabel ?? g.position ?? '',
    contact: (g) => g.contactNumbers[0] ?? g.contactNumber ?? '',
    city: (g) => g.city ?? '',
    height: (g) => g.height ?? '',
    age: (g) => g.age ?? null,
    education: (g) => g.education ?? '',
    start: (g) => g.startDate ?? '',
    end: (g) => g.endDate ?? '',
    reason: (g) => g.reason ?? '',
    remarks: (g) => g.remarks ?? '',
    // The Expired 201 Files column exists on all three section tables, so its
    // getter lives here rather than per-section.
    doc201Expired: doc201ExpiredRank,
    // Second sort mode on the same column: fewest days until the guard's next
    // NOT-YET-LAPSED doc expires. Pass the raw value (number | null) through —
    // useTableSort's comparator special-cases null/undefined to sort last
    // *regardless of direction* (the missing-value branch runs before the
    // asc/desc multiplier), which is exactly "nothing upcoming sorts last in
    // BOTH directions". Coalescing to Number.POSITIVE_INFINITY instead would
    // break this: Infinity is a normal number to the comparator, so on
    // descending sort it would come out *first*, not last.
    doc201Soonest: (g) => g.doc201SoonestDays,
  }
}

// Shared 5-column details block used by all three section tables. Keeps
// markup identical across sections so the toggle behaves consistently.
function DetailsHeaderCols({ state, toggle }: { state: SortState; toggle: (k: string) => void }) {
  return (
    <>
      <SortableTh sortKey="contact"   label="Contact"   state={state} onToggle={toggle} className={COL_CONTACT} />
      <SortableTh sortKey="city"      label="City"      state={state} onToggle={toggle} className={COL_CITY} />
      <SortableTh sortKey="height"    label="Height"    state={state} onToggle={toggle} className={COL_HEIGHT} />
      <SortableTh sortKey="age"       label="Age"       state={state} onToggle={toggle} className={COL_AGE} />
      <SortableTh sortKey="education" label="Education" state={state} onToggle={toggle} className={COL_EDUCATION} />
    </>
  )
}

function DetailsBodyCols({ g, openContacts }: { g: GuardRow; openContacts: (g: GuardRow) => void }) {
  return (
    <>
      <td className="px-4 py-1.5 text-gray-600 whitespace-nowrap"><ContactCell g={g} openContacts={openContacts} compact /></td>
      <td className="px-4 py-1.5 text-gray-600 whitespace-nowrap">
        {g.residence && g.city ? (
          <details className="block">
            {/* A long city is cut at the column edge; the tooltip keeps the full city and address. */}
            <summary className="flex cursor-pointer items-center gap-1 hover:underline list-none" title={g.residence.includes(g.city) ? g.residence : `${g.city} — ${g.residence}`}>
              <span className="truncate">{g.city}</span> <span className="text-xs text-gray-400">▾</span>
            </summary>
            <div className="relative z-10 mt-1 bg-white border border-gray-200 rounded px-2 py-1.5 shadow-sm text-xs text-gray-800 max-w-xs whitespace-normal">
              {g.residence}
            </div>
          </details>
        ) : <span className="block truncate" title={g.city ?? undefined}>{g.city ?? '—'}</span>}
      </td>
      <td className="px-4 py-1.5 text-gray-600 whitespace-nowrap">{g.height ?? '—'}</td>
      <td className="px-4 py-1.5 text-gray-600">{g.age ?? '—'}</td>
      <td className="px-4 py-1.5 text-gray-600 max-w-xs truncate" title={g.education ?? ''}>{g.education ?? '—'}</td>
    </>
  )
}

export function OnDutySection({
  guards, openMovement, openRequest, openContacts, isAdmin, showDetachment = false,
  emptyMessage = 'None.', arrivalSoundoff = false, viewMode = 'table', cardColumns = 1,
}: {
  guards: GuardRow[]
  openMovement: (g: GuardRow) => void
  openRequest: (g: GuardRow) => void
  openContacts: (g: GuardRow) => void
  isAdmin: boolean
  showDetachment?: boolean
  emptyMessage?: string
  /** On Duty Guards table only: render a dedicated "Sound-off" column (Arrival
   *  pill + Record Arrival) and a "Remarks" column after Guard Name, and move
   *  the arrival pill out of the Status column. Off for Pending / Other. */
  arrivalSoundoff?: boolean
  viewMode?: RosterViewMode
  cardColumns?: CardCols
}) {
  // The Sound-off column is sortable only on the On Duty table (where it
  // exists); `soundoff` ranks arrival urgency. Harmless to include otherwise.
  const getters = useMemo<SortGetters<GuardRow>>(() => ({ ...commonGetters(), soundoff: arrivalRank }), [])
  const { rows: sortedRaw, state, toggle } = useTableSort(guards, getters, { key: 'name', dir: 'asc' })
  // "Needs arrival" filter — when on, show only guards who still owe an arrival
  // sound-off (pending/overdue). On Duty table only.
  const [needsArrivalOnly, setNeedsArrivalOnly] = useState(false)
  const needsArrivalCount = useMemo(() => guards.filter(arrivalNeedsSoundoff).length, [guards])
  const [showDetails, setShowDetails] = useShowDetails('on-duty')
  const [showServiceRecord, setShowServiceRecord] = useServiceRecord('on-duty')
  const [showDoc201Expired, setShowDoc201Expired] = useDoc201Expired('on-duty')
  // "201 files" filter — tri-state: none / expired / expiring (mutually exclusive).
  const [doc201Mode, setDoc201Mode] = useState<Doc201FilterMode>('none')
  const doc201ExpiredGuardCount = useMemo(() => guards.filter(hasExpiredDoc201).length, [guards])
  const doc201ExpiringGuardCount = useMemo(() => guards.filter(hasExpiringDoc201).length, [guards])
  const doc201ExpiredTotal = useMemo(() => guards.reduce((n, g) => n + g.doc201Expired.length, 0), [guards])
  const doc201ExpiringTotal = useMemo(() => guards.reduce((n, g) => n + g.doc201Expiring.length, 0), [guards])
  const sorted = sortedRaw
  // The Sound-off column only earns its width when some guard in the section (not just this page) has
  // something to show in it.
  const showSoundoff = arrivalSoundoff && guards.some((g) => g.arrival)
  const filtered = useMemo(() => {
    let out = sorted
    if (needsArrivalOnly) out = out.filter(arrivalNeedsSoundoff)
    if (doc201Mode !== 'none') out = out.filter(doc201FilterPredicate(doc201Mode))
    return out
  }, [sorted, needsArrivalOnly, doc201Mode])
  const pagination = usePagination(filtered)
  const rows = pagination.slice
  const [cardBulk, setCardBulk] = useState<CardBulkSignal>({ open: false, nonce: 0 })
  const colSpan =
    1 /* Status */ + 1 /* Name */ + (showSoundoff ? 1 : 0) /* Sound-off */ + (arrivalSoundoff ? 1 : 0) /* Remarks */
    + (showDetachment ? 1 : 0)
    + (showDetails ? 5 : 0)
    + (showServiceRecord ? 3 : 0) /* Offenses + EW Tenure + Det Tenure */
    + (showDoc201Expired ? 1 : 0) /* Expired 201 Files */
    + 1 /* Action */ + 1 /* filler */
  return (
    <>
      {/* Phones stack: pills get the full width (three of them do not fit
          beside the bulk controls at 390px — they wrapped one-per-line into a
          ragged column while "Expand all" / "Collapse all" broke onto two lines
          each). From md the original single justify-between row returns. */}
      <div className="flex flex-col items-stretch gap-1.5 mb-1 md:flex-row md:flex-wrap md:items-center md:justify-between md:gap-2">
        {/* Filter pills — arrivals due (amber) then expired 201 (red). Each is
            rendered when it would match something, OR it's the currently
            active filter (kept visible at count zero so a filter that just
            emptied out stays explained + clickable-to-clear rather than
            vanishing — see shouldShowFilterPill). */}
        {/* shrink-0 + the band's md:flex-wrap: the column-toggle row on the
            right is ~1000px wide, so justify-between used to crush the pills to
            min-content and stack them one-per-line even on a 1440px desktop.
            Now the pills keep their natural width and the toggle row drops to
            its own line when there isn't room for both. */}
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {arrivalSoundoff && shouldShowFilterPill(needsArrivalCount, needsArrivalOnly) && (
            <button
              type="button"
              onClick={() => setNeedsArrivalOnly((v) => !v)}
              aria-pressed={needsArrivalOnly}
              className={`inline-flex ${TAP_ALWAYS} items-center gap-1.5 rounded-full px-3 py-1.5 md:px-2.5 md:py-1 text-xs font-medium border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 focus-visible:ring-offset-2 ${
                needsArrivalOnly
                  ? 'bg-amber-600 text-white border-amber-600'
                  : 'bg-amber-50 text-amber-800 border-amber-300 hover:bg-amber-100'
              }`}
              title={needsArrivalOnly ? 'Show all on-duty guards' : 'Show only guards who still owe an arrival sound-off'}
            >
              <TriangleAlert className="h-3.5 w-3.5" aria-hidden />
              {needsArrivalOnly ? 'Showing arrivals due' : 'Arrivals due'} ({needsArrivalCount})
            </button>
          )}
          <Doc201PillGroup
            mode={doc201Mode}
            setMode={setDoc201Mode}
            expiredCount={doc201ExpiredGuardCount}
            expiringCount={doc201ExpiringGuardCount}
            revealColumn={() => setShowDoc201Expired(true)}
          />
        </div>
        {viewMode === 'table' ? (
          <div className="flex items-center gap-3">
            <TableBulkToggle allShown={showDetails && showServiceRecord && showDoc201Expired} onSetAll={(open) => { setShowDetails(open); setShowServiceRecord(open); setShowDoc201Expired(open) }} />
            <DetailsToggle showDetails={showDetails} setShowDetails={setShowDetails} />
            <ServiceRecordToggle show={showServiceRecord} setShow={setShowServiceRecord} />
            <Doc201ExpiredToggle show={showDoc201Expired} setShow={setShowDoc201Expired} count={doc201ExpiredTotal} expiringCount={doc201ExpiringTotal} />
          </div>
        ) : (
          <CardBulkControls
            onExpandAll={() => setCardBulk((s) => ({ open: true, nonce: s.nonce + 1 }))}
            onCollapseAll={() => setCardBulk((s) => ({ open: false, nonce: s.nonce + 1 }))}
          />
        )}
      </div>
      {/* Card view */}
      <div className={viewMode === 'cards' ? `grid grid-cols-1 ${CARD_GRID_CLASS[cardColumns]} items-start gap-2` : 'hidden'}>
        {rows.length === 0 ? <CardsEmpty message={emptyMessage} /> : rows.map((g) => (
          <OnDutyCard
            key={g.id} g={g} isAdmin={isAdmin} showDetachment={showDetachment}
            arrivalSoundoff={arrivalSoundoff}
            openMovement={openMovement} openRequest={openRequest} openContacts={openContacts}
            bulkSignal={cardBulk}
          />
        ))}
      </div>
      {/* Table view */}
      <div className={viewMode === 'cards' ? 'hidden' : 'bg-white border border-gray-200 rounded-lg overflow-x-auto'}>
        <table className="text-sm table-fixed w-full">
          <thead className="bg-gray-50 text-gray-600 text-xs uppercase tracking-wide">
            <tr>
              <SortableTh sortKey="status" label="Status" state={state} onToggle={toggle} className={`${COL_STAT} ${STICKY_STAT_TH}`} />
              <SortableTh sortKey="name"   label="Guard Name" state={state} onToggle={toggle} className={`${COL_NAME} ${STICKY_NAME_TH}`} />
              <th className={`px-2 py-2 text-left ${COL_ACTION}`}>Action</th>
              {showSoundoff && <SortableTh sortKey="soundoff" label="Sound-off" state={state} onToggle={toggle} className={COL_SOUNDOFF} />}
              {arrivalSoundoff && <SortableTh sortKey="remarks" label="Remarks" state={state} onToggle={toggle} className={COL_REMARKS} />}
              {showDetachment && <SortableTh sortKey="detachment" label="Detachment" state={state} onToggle={toggle} className={COL_DETACH} />}
              {showDetails && <DetailsHeaderCols state={state} toggle={toggle} />}
              {showServiceRecord && <ServiceRecordHeaderCols state={state} toggle={toggle} />}
              {showDoc201Expired && <Doc201ExpiredHeaderCol state={state} toggle={toggle} />}
              {/* Width-less filler absorbs leftover width so the fixed columns
                  stay at their COL_* widths and align across the sections. */}
              <th className="p-0" />
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {rows.length === 0 && (
              <tr><td colSpan={colSpan} className="px-4 py-6 text-center text-gray-500">{emptyMessage}</td></tr>
            )}
            {rows.map((g) => (
              <tr key={g.id}>
                <StatusCell g={g} openMovement={openMovement} showArrival={!arrivalSoundoff} />
                <td className={`px-4 py-1.5 ${STICKY_NAME_TD}`}>
                  <NameLink g={g} isAdmin={isAdmin} compact />
                </td>
                <td className="px-2 py-1.5 whitespace-nowrap">
                  <GuardRowActions
                    g={g}
                    section="on_duty"
                    isAdmin={isAdmin}
                    canFileMovement
                    compact
                    onFileMovement={openMovement}
                    onFileRequest={openRequest}
                  />
                </td>
                {showSoundoff && <ArrivalSoundoffCell g={g} />}
                {arrivalSoundoff && <td className="px-4 py-1.5"><RemarksCell g={g} /></td>}
                {showDetachment && <td className="px-4 py-1.5 text-gray-700 text-xs whitespace-nowrap">{g.detachmentName ?? '—'}</td>}
                {showDetails && <DetailsBodyCols g={g} openContacts={openContacts} />}
                {showServiceRecord && <ServiceRecordBodyCols g={g} />}
                {showDoc201Expired && <Doc201ExpiredBodyCol g={g} />}
                <td className="p-0" />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <TablePagination {...pagination} />
    </>
  )
}

function formatPeriod(start: string | null, end: string | null): string {
  if (!start) return '—'
  const s = new Date(start + 'T12:00:00Z')
  if (!end) {
    return `${s.toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })} – ongoing`
  }
  const e = new Date(end + 'T12:00:00Z')
  const days = Math.round((e.getTime() - s.getTime()) / 86_400_000) + 1
  const dayLabel = days === 1 ? '1 day' : `${days} days`
  if (s.getUTCFullYear() === e.getUTCFullYear() && s.getUTCMonth() === e.getUTCMonth()) {
    const month = s.toLocaleDateString('en-PH', { month: 'short', timeZone: 'UTC' })
    return `${month} ${s.getUTCDate()}–${e.getUTCDate()}, ${e.getUTCFullYear()} (${dayLabel})`
  }
  const startStr = s.toLocaleDateString('en-PH', { month: 'short', day: 'numeric', timeZone: 'UTC' })
  const endStr = e.toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
  return `${startStr} – ${endStr} (${dayLabel})`
}

// "Out since {Mon D} · {N}d" for an out guard with no movement Period to show
// (e.g. awol_notice_sent / status-only). Noon-UTC anchored on both dates so the
// label is hydration-stable (server-UTC vs browser-PHT render identically).
function outSinceLabel(outSince: string, today: string): string {
  const d = new Date(outSince + 'T12:00:00Z')
  const monD = d.toLocaleDateString('en-PH', { month: 'short', day: 'numeric', timeZone: 'UTC' })
  const days = Math.round((new Date(today + 'T12:00:00Z').getTime() - d.getTime()) / 86_400_000)
  return days > 0 ? `Out since ${monD} · ${days}d` : `Out since ${monD}`
}

export function OnLeaveSection({
  guards, openMovement, openRequest, openContacts, open3rdDay, isAdmin, showDetachment = false,
  today, emptyMessage = 'None.', viewMode = 'table', cardColumns = 1,
}: {
  guards: GuardRow[]
  openMovement: (g: GuardRow) => void
  openRequest: (g: GuardRow) => void
  openContacts: (g: GuardRow) => void
  open3rdDay: (g: GuardRow) => void
  isAdmin: boolean
  showDetachment?: boolean
  /** PHT today (YYYY-MM-DD) — drives the "Out since · Nd" fallback label. */
  today: string
  emptyMessage?: string
  viewMode?: RosterViewMode
  cardColumns?: CardCols
}) {
  const getters = useMemo<SortGetters<GuardRow>>(() => ({
    ...commonGetters(),
    // Uses the section's `today` prop (PHT calendar date) — never the device
    // clock, or a skewed phone can disagree with the server HTML.
    daysDue: (g) => {
      const baseIso = g.latest3rdDayDate ?? g.leaveStart ?? g.startDate
      if (!baseIso) return null
      return 3 - diffDaysPHT(baseIso, today)
    },
    lastUpdate: (g) => g.latest3rdDayDate ?? '',
    // 3rd Day Leave Update — sort guards who need a call (0) before those
    // for whom it's not applicable (1). Ties break by name (handled by
    // localeCompare in useTableSort).
    thirdDayRequired: (g) => THIRD_DAY_UPDATE_STATUSES.has(g.status) ? 0 : 1,
  }), [today])
  const { rows: sorted, state, toggle } = useTableSort(guards, getters, { key: 'name', dir: 'asc' })
  const [showDetails, setShowDetails] = useShowDetails('on-leave')
  const [showServiceRecord, setShowServiceRecord] = useServiceRecord('on-leave')
  const [showDoc201Expired, setShowDoc201Expired] = useDoc201Expired('on-leave')
  const [doc201Mode, setDoc201Mode] = useState<Doc201FilterMode>('none')
  const doc201ExpiredGuardCount = useMemo(() => guards.filter(hasExpiredDoc201).length, [guards])
  const doc201ExpiringGuardCount = useMemo(() => guards.filter(hasExpiringDoc201).length, [guards])
  const doc201ExpiredTotal = useMemo(() => guards.reduce((n, g) => n + g.doc201Expired.length, 0), [guards])
  const doc201ExpiringTotal = useMemo(() => guards.reduce((n, g) => n + g.doc201Expiring.length, 0), [guards])
  const filtered = useMemo(
    () => (doc201Mode !== 'none' ? sorted.filter(doc201FilterPredicate(doc201Mode)) : sorted),
    [sorted, doc201Mode],
  )
  const pagination = usePagination(filtered)
  const rows = pagination.slice
  const [cardBulk, setCardBulk] = useState<CardBulkSignal>({ open: false, nonce: 0 })
  const colSpan = 1 /*Status*/ + 1 /*Name*/ + (showDetachment ? 1 : 0)
    + (showDetails ? 5 : 0) /* Contact + City + Height + Age + Education */
    + (showServiceRecord ? 3 : 0) /* Offenses + EW Tenure + Det Tenure */
    + (showDoc201Expired ? 1 : 0) /* Expired 201 Files */
    + 1 /*Period*/ + 1 /*Reason*/
    + 1 /*3rd Day Update*/ + 1 /*Last Update*/ + 1 /*Days Due*/ + 1 /*Remarks*/
    + 1 /*Action*/ + 1 /*filler*/
  return (
    <>
      <div className="flex flex-col items-stretch gap-1.5 mb-1 md:flex-row md:flex-wrap md:items-center md:justify-between md:gap-2">
        {/* shrink-0 + the band's md:flex-wrap: the column-toggle row on the
            right is ~1000px wide, so justify-between used to crush the pills to
            min-content and stack them one-per-line even on a 1440px desktop.
            Now the pills keep their natural width and the toggle row drops to
            its own line when there isn't room for both. */}
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Doc201PillGroup
            mode={doc201Mode}
            setMode={setDoc201Mode}
            expiredCount={doc201ExpiredGuardCount}
            expiringCount={doc201ExpiringGuardCount}
            revealColumn={() => setShowDoc201Expired(true)}
          />
        </div>
        {viewMode === 'table' ? (
          <div className="flex items-center gap-3">
            <TableBulkToggle allShown={showDetails && showServiceRecord && showDoc201Expired} onSetAll={(open) => { setShowDetails(open); setShowServiceRecord(open); setShowDoc201Expired(open) }} />
            <DetailsToggle showDetails={showDetails} setShowDetails={setShowDetails} />
            <ServiceRecordToggle show={showServiceRecord} setShow={setShowServiceRecord} />
            <Doc201ExpiredToggle show={showDoc201Expired} setShow={setShowDoc201Expired} count={doc201ExpiredTotal} expiringCount={doc201ExpiringTotal} />
          </div>
        ) : (
          <CardBulkControls
            onExpandAll={() => setCardBulk((s) => ({ open: true, nonce: s.nonce + 1 }))}
            onCollapseAll={() => setCardBulk((s) => ({ open: false, nonce: s.nonce + 1 }))}
          />
        )}
      </div>
      {/* Card view */}
      <div className={viewMode === 'cards' ? `grid grid-cols-1 ${CARD_GRID_CLASS[cardColumns]} items-start gap-2` : 'hidden'}>
        {rows.length === 0 ? <CardsEmpty message={emptyMessage} /> : rows.map((g) => (
          <OnLeaveCard
            key={g.id} g={g} isAdmin={isAdmin} showDetachment={showDetachment} today={today}
            openMovement={openMovement} openRequest={openRequest} openContacts={openContacts} open3rdDay={open3rdDay}
            bulkSignal={cardBulk}
          />
        ))}
      </div>
      {/* Table view */}
      <div className={viewMode === 'cards' ? 'hidden' : 'bg-white border border-gray-200 rounded-lg overflow-x-auto'}>
        <table className="text-sm table-fixed w-full">
          <thead className="bg-gray-50 text-gray-600 text-xs uppercase tracking-wide">
            <tr>
              <SortableTh sortKey="status" label="Status"     state={state} onToggle={toggle} className={`${COL_STAT} ${STICKY_STAT_TH}`} />
              <SortableTh sortKey="name"   label="Guard Name" state={state} onToggle={toggle} className={`${COL_NAME} ${STICKY_NAME_TH}`} />
              <th className={`px-2 py-2 text-left ${COL_ACTION}`}>Action</th>
              {showDetachment && <SortableTh sortKey="detachment" label="Detachment" state={state} onToggle={toggle} className={COL_DETACH} />}
              {showDetails && <DetailsHeaderCols state={state} toggle={toggle} />}
              {showServiceRecord && <ServiceRecordHeaderCols state={state} toggle={toggle} />}
              {showDoc201Expired && <Doc201ExpiredHeaderCol state={state} toggle={toggle} />}
              <SortableTh sortKey="start"    label="Period"   state={state} onToggle={toggle} className={COL_PERIOD} />
              <SortableTh sortKey="reason"   label="Reason"   state={state} onToggle={toggle} className={COL_REASON} />
              <SortableTh sortKey="thirdDayRequired" label="3rd Day Leave Update" state={state} onToggle={toggle} className={COL_3RD_DAY} />
              <SortableTh sortKey="lastUpdate" label="Last Update" state={state} onToggle={toggle} className={COL_DATE} />
              <SortableTh sortKey="daysDue"    label="Days Due"    state={state} onToggle={toggle} className={COL_DAYS_DUE} />
              <SortableTh sortKey="remarks"    label="Remarks"     state={state} onToggle={toggle} className={COL_REMARKS} />
              <th className="p-0" />{/* filler — see On Duty table */}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {rows.length === 0 && (
              <tr><td colSpan={colSpan} className="px-4 py-6 text-center text-gray-500">{emptyMessage}</td></tr>
            )}
            {rows.map((g) => (
              <tr key={g.id}>
                <StatusCell g={g} openMovement={openMovement} />
                <td className={`px-4 py-1.5 ${STICKY_NAME_TD}`}>
                  <NameLink g={g} isAdmin={isAdmin} compact />
                </td>
                <td className="px-2 py-1.5 whitespace-nowrap">
                  <GuardRowActions
                    g={g}
                    section="on_leave"
                    isAdmin={isAdmin}
                    canFileMovement
                    compact
                    onFileMovement={openMovement}
                    onFileRequest={openRequest}
                  />
                </td>
                {showDetachment && <td className="px-4 py-1.5 text-gray-700 text-xs whitespace-nowrap">{g.detachmentName ?? '—'}</td>}
                {showDetails && <DetailsBodyCols g={g} openContacts={openContacts} />}
                {showServiceRecord && <ServiceRecordBodyCols g={g} />}
                {showDoc201Expired && <Doc201ExpiredBodyCol g={g} />}
                {/* Period — the leave/movement window when one exists; otherwise
                    fall back to "Out since · Nd" from employees_status_audit so
                    status-only out guards (e.g. awol_notice_sent, no movement
                    record) still show how long they've been out. */}
                <td className="px-4 py-1.5 text-gray-600 whitespace-nowrap">
                  {g.startDate
                    ? formatPeriod(g.startDate, g.endDate)
                    : g.outSince
                      ? <span className="text-gray-500">{outSinceLabel(g.outSince, today)}</span>
                      : '—'}
                </td>
                <td className="px-4 py-1.5 text-gray-600 max-w-xs truncate" title={g.reason ?? ''}>{g.reason ?? '—'}</td>
                <td className="px-4 py-1.5 whitespace-nowrap">
                  {THIRD_DAY_UPDATE_STATUSES.has(g.status) ? (
                    <button
                      type="button"
                      onClick={() => open3rdDay(g)}
                      className={`inline-flex items-center text-xs rounded-md px-2.5 py-1.5 md:py-0 md:h-7 font-medium text-white bg-purple-600 hover:bg-purple-700 ${TAP_MD}`}
                    >
                      + Submit Update
                    </button>
                  ) : (
                    <span className="text-xs text-gray-400 italic">Not applicable</span>
                  )}
                </td>
                <td className="px-4 py-1.5 whitespace-nowrap">
                  {THIRD_DAY_UPDATE_STATUSES.has(g.status) ? (
                    g.latest3rdDayDate ? (
                      <button
                        type="button"
                        onClick={() => open3rdDay(g)}
                        className={`inline-flex items-center text-blue-700 hover:underline tabular-nums md:h-7 ${TAP_MD}`}
                        title="Log another call"
                      >
                        {g.latest3rdDayDate}
                      </button>
                    ) : (
                      <span className="text-gray-400">—</span>
                    )
                  ) : (
                    <span className="text-gray-400">—</span>
                  )}
                </td>
                <td className="px-4 py-1.5 text-gray-600 whitespace-nowrap"><DaysDueCell g={g} today={today} /></td>
                <td className="px-4 py-1.5"><RemarksCell g={g} /></td>
                <td className="p-0" />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <TablePagination {...pagination} />
    </>
  )
}

export function OutSection({
  guards, openMovement, openRequest, openContacts, showMovement, isAdmin, showDetachment = false,
  emptyMessage = 'None.', viewMode = 'table', cardColumns = 1,
}: {
  guards: GuardRow[]
  openMovement: (g: GuardRow) => void
  openRequest: (g: GuardRow) => void
  openContacts: (g: GuardRow) => void
  showMovement: boolean
  isAdmin: boolean
  showDetachment?: boolean
  emptyMessage?: string
  viewMode?: RosterViewMode
  cardColumns?: CardCols
}) {
  const getters = useMemo<SortGetters<GuardRow>>(() => commonGetters(), [])
  const { rows: sorted, state, toggle } = useTableSort(guards, getters, { key: 'name', dir: 'asc' })
  const [showDetails, setShowDetails] = useShowDetails('out')
  const [showServiceRecord, setShowServiceRecord] = useServiceRecord('out')
  const [showDoc201Expired, setShowDoc201Expired] = useDoc201Expired('out')
  const [doc201Mode, setDoc201Mode] = useState<Doc201FilterMode>('none')
  const doc201ExpiredGuardCount = useMemo(() => guards.filter(hasExpiredDoc201).length, [guards])
  const doc201ExpiringGuardCount = useMemo(() => guards.filter(hasExpiringDoc201).length, [guards])
  const doc201ExpiredTotal = useMemo(() => guards.reduce((n, g) => n + g.doc201Expired.length, 0), [guards])
  const doc201ExpiringTotal = useMemo(() => guards.reduce((n, g) => n + g.doc201Expiring.length, 0), [guards])
  const filtered = useMemo(
    () => (doc201Mode !== 'none' ? sorted.filter(doc201FilterPredicate(doc201Mode)) : sorted),
    [sorted, doc201Mode],
  )
  const pagination = usePagination(filtered)
  const slice = pagination.slice
  const [cardBulk, setCardBulk] = useState<CardBulkSignal>({ open: false, nonce: 0 })
  const colSpan = 1 /*Status*/ + 1 /*Name*/ + (showDetachment ? 1 : 0)
    + (showDetails ? 5 : 0)
    + (showServiceRecord ? 3 : 0) /* Offenses + EW Tenure + Det Tenure */
    + (showDoc201Expired ? 1 : 0) /* Expired 201 Files */
    + 1 /*Start*/ + 1 /*Reason*/ + 1 /*Remarks*/
    + 1 /*Action*/ + 1 /*filler*/

  return (
    <>
      <div className="flex flex-col items-stretch gap-1.5 mb-1 md:flex-row md:flex-wrap md:items-center md:justify-between md:gap-2">
        {/* shrink-0 + the band's md:flex-wrap: the column-toggle row on the
            right is ~1000px wide, so justify-between used to crush the pills to
            min-content and stack them one-per-line even on a 1440px desktop.
            Now the pills keep their natural width and the toggle row drops to
            its own line when there isn't room for both. */}
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Doc201PillGroup
            mode={doc201Mode}
            setMode={setDoc201Mode}
            expiredCount={doc201ExpiredGuardCount}
            expiringCount={doc201ExpiringGuardCount}
            revealColumn={() => setShowDoc201Expired(true)}
          />
        </div>
        {viewMode === 'table' ? (
          <div className="flex items-center gap-3">
            <TableBulkToggle allShown={showDetails && showServiceRecord && showDoc201Expired} onSetAll={(open) => { setShowDetails(open); setShowServiceRecord(open); setShowDoc201Expired(open) }} />
            <DetailsToggle showDetails={showDetails} setShowDetails={setShowDetails} />
            <ServiceRecordToggle show={showServiceRecord} setShow={setShowServiceRecord} />
            <Doc201ExpiredToggle show={showDoc201Expired} setShow={setShowDoc201Expired} count={doc201ExpiredTotal} expiringCount={doc201ExpiringTotal} />
          </div>
        ) : (
          <CardBulkControls
            onExpandAll={() => setCardBulk((s) => ({ open: true, nonce: s.nonce + 1 }))}
            onCollapseAll={() => setCardBulk((s) => ({ open: false, nonce: s.nonce + 1 }))}
          />
        )}
      </div>
      {/* Card view */}
      <div className={viewMode === 'cards' ? `grid grid-cols-1 ${CARD_GRID_CLASS[cardColumns]} items-start gap-2` : 'hidden'}>
        {slice.length === 0 ? <CardsEmpty message={emptyMessage} /> : slice.map((g) => (
          <OutCard
            key={g.id} g={g} isAdmin={isAdmin} showDetachment={showDetachment} showMovement={showMovement}
            openMovement={openMovement} openRequest={openRequest} openContacts={openContacts}
            bulkSignal={cardBulk}
          />
        ))}
      </div>
      {/* Table view */}
      <div className={viewMode === 'cards' ? 'hidden' : 'bg-white border border-gray-200 rounded-lg overflow-x-auto'}>
        <table className="text-sm table-fixed w-full">
          <thead className="bg-gray-50 text-gray-600 text-xs uppercase tracking-wide">
            <tr>
              <SortableTh sortKey="status" label="Status"     state={state} onToggle={toggle} className={`${COL_STAT} ${STICKY_STAT_TH}`} />
              <SortableTh sortKey="name"   label="Guard Name" state={state} onToggle={toggle} className={`${COL_NAME} ${STICKY_NAME_TH}`} />
              <th className={`px-2 py-2 text-left ${COL_ACTION}`}>Action</th>
              {showDetachment && <SortableTh sortKey="detachment" label="Detachment" state={state} onToggle={toggle} className={COL_DETACH} />}
              {showDetails && <DetailsHeaderCols state={state} toggle={toggle} />}
              {showServiceRecord && <ServiceRecordHeaderCols state={state} toggle={toggle} />}
              {showDoc201Expired && <Doc201ExpiredHeaderCol state={state} toggle={toggle} />}
              <SortableTh sortKey="start"    label="Start"    state={state} onToggle={toggle} className={COL_DATE} />
              <SortableTh sortKey="reason"   label="Reason"   state={state} onToggle={toggle} className={COL_REASON} />
              <SortableTh sortKey="remarks"  label="Remarks"  state={state} onToggle={toggle} className={COL_REMARKS} />
              <th className="p-0" />{/* filler — see On Duty table */}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {slice.length === 0 && (
              <tr><td colSpan={colSpan} className="px-4 py-6 text-center text-gray-500">{emptyMessage}</td></tr>
            )}
            {slice.map((g) => (
              <tr key={g.id}>
                <StatusCell g={g} openMovement={openMovement} showMovement={showMovement} />
                <td className={`px-4 py-1.5 ${STICKY_NAME_TD}`}>
                  <NameLink g={g} isAdmin={isAdmin} compact />
                </td>
                <td className="px-2 py-1.5 whitespace-nowrap">
                  <GuardRowActions
                    g={g}
                    section="out"
                    isAdmin={isAdmin}
                    canFileMovement={showMovement}
                    compact
                    onFileMovement={openMovement}
                    onFileRequest={openRequest}
                  />
                </td>
                {showDetachment && <td className="px-4 py-1.5 text-gray-700 text-xs whitespace-nowrap">{g.detachmentName ?? '—'}</td>}
                {showDetails && <DetailsBodyCols g={g} openContacts={openContacts} />}
                {showServiceRecord && <ServiceRecordBodyCols g={g} />}
                {showDoc201Expired && <Doc201ExpiredBodyCol g={g} />}
                <td className="px-4 py-1.5 text-gray-600 whitespace-nowrap">{g.startDate ?? '—'}</td>
                <td className="px-4 py-1.5 text-gray-600 max-w-xs truncate" title={g.reason ?? ''}>{g.reason ?? '—'}</td>
                <td className="px-4 py-1.5"><RemarksCell g={g} /></td>
                <td className="p-0" />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <TablePagination {...pagination} />
    </>
  )
}
