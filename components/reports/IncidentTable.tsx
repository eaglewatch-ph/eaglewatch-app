'use client'

import { useEffect, useId, useMemo, useState } from 'react'
import Link from 'next/link'
import type { RiskCategory } from '@/types/reports'
import { CiLiveLinkChip } from '@/app/dashboard/reports/securityassistant/critical-incident/CiLiveLinkChip'
import { CARD_GRID_CLASS, type CardCols } from '@/lib/use-card-columns'
import type { SortState } from '@/lib/queue-page/sort'
import { sortIncidents, type IncidentSortKey } from '@/lib/reports/incident-sort'
import { isFutureDated } from '@/lib/reports/incident-flags'
import { useTableSort } from '@/lib/use-table-sort'
import { ownerLabel } from '@/lib/critical-incidents/owner'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

const PAGE_SIZE_OPTIONS = [10, 25, 50, 100] as const
const DEFAULT_PAGE_SIZE = 10

const BASE = '/dashboard/reports/securityassistant/critical-incident'

const RISK_DOT: Record<RiskCategory, string> = {
  blue:   'bg-blue-500',
  red:    'bg-red-500',
  orange: 'bg-orange-500',
  green:  'bg-green-500',
}

const CODE_LABEL: Record<RiskCategory, string> = {
  blue:   'Code Blue',
  red:    'Code Red',
  orange: 'Code Orange',
  green:  'Code Green',
}

function fmtDate(iso: string) {
  const d = new Date(iso)
  const date = d.toLocaleDateString('en-PH', { dateStyle: 'medium', timeZone: 'Asia/Manila' })
  const time = d.toLocaleTimeString('en-PH', { timeStyle: 'short', timeZone: 'Asia/Manila' })
  return { date, time }
}

/** Amber "future" chip. An incident cannot happen after it was filed, so this
 *  always means a mistyped date — and the default newest-first order pins the
 *  row to the top of the list until someone corrects it. */
function FutureDateChip() {
  return (
    <span
      title="This incident is dated in the future — the date was almost certainly mistyped. Open the report and correct it."
      className="ml-1 inline-block rounded-full border border-amber-300 bg-amber-50 px-1.5 py-px align-middle text-[10px] font-semibold text-amber-800"
    >
      future
    </span>
  )
}

function DateCell({ iso, now, flagFuture = false }: { iso: string; now: number; flagFuture?: boolean }) {
  const { date, time } = fmtDate(iso)
  return (
    <td className="px-3 py-3 border-b border-gray-100 whitespace-nowrap">
      <p className="text-xs text-gray-600">
        {date}
        {flagFuture && isFutureDated(iso, now) && <FutureDateChip />}
      </p>
      <p className="text-xs text-gray-400">{time}</p>
    </td>
  )
}

function daysBetween(from: string, now: number, to?: string): number {
  const end = to ? new Date(to).getTime() : now
  return Math.max(0, Math.floor((end - new Date(from).getTime()) / (1000 * 60 * 60 * 24)))
}

function fmtDays(days: number): string {
  return days === 0 ? 'Today' : days === 1 ? '1 day' : `${days} days`
}

/** The sortable columns, in the order they appear. `Open Days` and `Days Before
 *  Closed` share the `days` key — same slot, and `sortIncidents` already
 *  measures the right span for whichever section it is given. Labels here feed
 *  BOTH the desktop header cells and the card-view sort dropdown, so a column
 *  can never be sortable in one view and missing from the other. */
const SORT_COLUMNS: { key: IncidentSortKey; label: string; activeOnly?: boolean; resolvedOnly?: boolean }[] = [
  { key: 'incidentRef', label: 'Ref' },
  { key: 'risk', label: 'Risk Code' },
  { key: 'detachment', label: 'Detachment' },
  { key: 'incidentType', label: 'Incident Type' },
  { key: 'incidentDate', label: 'Date of Incident' },
  { key: 'reportedAt', label: 'Date Reported' },
  { key: 'days', label: 'Open Days', activeOnly: true },
  { key: 'resolvedAt', label: 'Resolved On', resolvedOnly: true },
  { key: 'days', label: 'Days Before Closed', resolvedOnly: true },
  { key: 'saName', label: 'Security Assistant' },
  { key: 'owner', label: 'Owner' },
]

/** Which direction a fresh click on a column should start in. Dates and
 *  durations read most-recent / longest-first by default (that is what someone
 *  scanning a queue wants); text and severity start ascending. */
const DEFAULT_DIR: Record<IncidentSortKey, 'asc' | 'desc'> = {
  // Refs are sequential, so "newest first" is the useful default, matching the
  // dates rather than the other text columns.
  incidentRef: 'desc',
  risk: 'asc',
  detachment: 'asc',
  incidentType: 'asc',
  incidentDate: 'desc',
  reportedAt: 'desc',
  resolvedAt: 'desc',
  days: 'desc',
  saName: 'asc',
  owner: 'asc',
}

/** Plain-language direction labels for the card-view dropdown. "Ascending" is
 *  meaningless for a risk band or a duration, so each key spells out what the
 *  order actually means. */
const ASC_HINT: Record<IncidentSortKey, string> = {
  incidentRef: 'oldest ref first',
  risk: 'most critical first',
  detachment: 'A to Z',
  incidentType: 'A to Z',
  incidentDate: 'oldest first',
  reportedAt: 'oldest first',
  resolvedAt: 'oldest first',
  days: 'fewest days first',
  saName: 'A to Z',
  owner: 'A to Z',
}
const DESC_HINT: Record<IncidentSortKey, string> = {
  incidentRef: 'newest ref first',
  risk: 'least critical first',
  detachment: 'Z to A',
  incidentType: 'Z to A',
  incidentDate: 'newest first',
  reportedAt: 'newest first',
  resolvedAt: 'newest first',
  days: 'most days first',
  saName: 'Z to A',
  owner: 'Z to A',
}

/**
 * A clickable column header. Mirrors the convention already used by
 * DemandTable: `aria-sort` for assistive tech, an arrow for sighted readers,
 * and the label itself as the hit target.
 *
 * Defined at MODULE scope, not inside IncidentTable. A component declared in a
 * render body gets a fresh identity every render, so React unmounts and
 * remounts this `<th>`'s button on each sort — which throws away keyboard
 * focus immediately after the user activates it.
 */
function SortTh({ sortKey, sort, onToggle, label, display, className = '' }: {
  sortKey: IncidentSortKey
  sort: SortState
  onToggle: (key: IncidentSortKey) => void
  /** Plain-text column name, for the tooltip. Passed explicitly rather than
   *  looked up: `Open Days` and `Days Before Closed` share the `days` key, so
   *  a lookup by key would label the Resolved column "Open Days". */
  label: string
  /** Rendered header content when it differs from `label` (line breaks). */
  display?: React.ReactNode
  className?: string
}) {
  const active = sort?.key === sortKey
  const next = active && sort.dir === 'asc' ? 'descending' : 'ascending'
  return (
    <th
      scope="col"
      aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
      className={`px-3 py-3 text-left text-xs font-semibold text-gray-600 ${className}`}
    >
      <button
        type="button"
        onClick={() => onToggle(sortKey)}
        title={`Sort by ${label} (${next})`}
        className={cn(TAP_MD, 'inline-flex items-center gap-1 font-semibold text-left hover:text-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded')}
      >
        {display ?? label}
        {/* U+FE0E (variation selector-15) forces TEXT presentation on the
            neutral ↕ — without it macOS/iOS render it as a boxed emoji glyph
            that reads as a broken character next to the plain ↑ / ↓. */}
        <span aria-hidden="true" className={active ? 'text-blue-600' : 'text-gray-300'}>
          {active ? (sort.dir === 'asc' ? '↑' : '↓') : '↕︎'}
        </span>
      </button>
    </th>
  )
}

function DaysCell({ days, resolved }: { days: number; resolved: boolean }) {
  const cls = resolved
    ? days <= 3 ? 'text-emerald-600' : days <= 7 ? 'text-orange-400' : 'text-red-500'
    : days >= 8 ? 'text-red-600 font-semibold' : days >= 4 ? 'text-orange-500 font-medium' : 'text-gray-500'
  return (
    <td className="px-3 py-3 border-b border-gray-100 whitespace-nowrap">
      <span className={`text-xs ${cls}`}>{fmtDays(days)}</span>
    </td>
  )
}

export interface IncidentRow {
  id: string
  incident_ref: string | null
  risk_category: string
  incident_type: string | null
  incident_date: string
  created_at: string
  status: string
  review_status: string
  is_resolved: boolean
  resolved_at: string | null
  sa_id: string | null
  /** Auth-user id of the submitter — drives the per-row "Edit" affordance
   *  (matches the detail page's `canEdit = isAdmin || userId === submitted_by`). */
  submitted_by?: string | null
  /** Case owner (profiles.id). */
  assigned_to?: string | null
  owner?: { full_name: string | null } | null
  /** FK to detachments — used by the view-sheet's fix-link for a missing detachment email. */
  detachment_id?: string | null
  /** `client_id` is the detachment's client — used by the view-sheet's fix-links
   *  to deep-link the client-related recipient groups to that specific client. */
  detachments: { name: string; client_id?: string | null } | null
  security_assistants: { full_name: string } | null
}

/** Owner cell text — thin wrapper over the shared `ownerLabel` helper (also
 *  used by the incident detail page) so "Unowned" / "You" / the owner's name
 *  read identically everywhere the case owner is shown. */
function ownerCell(inc: IncidentRow, viewerId?: string | null): string {
  return ownerLabel({ assignedTo: inc.assigned_to ?? null, ownerName: inc.owner?.full_name ?? null }, viewerId ?? null)
}

interface Props {
  rows: IncidentRow[]
  showResolved: boolean
  view: 'cards' | 'table'
  /** When true, renders row checkboxes. Selection is controlled by the parent. */
  selectable?: boolean
  /** Controlled: is this row selected? */
  isSelected?: (id: string) => boolean
  /** Controlled: toggle a single row. Captures shiftKey for range-select. */
  onToggle?: (id: string, opts?: { shift?: boolean }) => void
  /** Controlled: toggle all rows on the current page. */
  onTogglePage?: (ids: string[], checked: boolean) => void
  /** When provided, the row "View" button / card tap opens the parent sheet
   *  instead of navigating to the detail page. */
  onView?: (id: string) => void
  /** Admins: when provided, every row gets an always-visible "Preview email" action (opens the parent's preview dialog). */
  onPreview?: (id: string) => void
  /** Reports the section's full display order (every page, after the sort)
   *  whenever it changes, so the parent's shift-click ranges and the quick-look
   *  sheet's prev/next follow what is on screen. Pass a stable function (a
   *  useState setter): an inline arrow would re-fire on every render. */
  onOrderChange?: (ids: string[]) => void
  /** Set of CI ids that have a live (unrevoked, unexpired) public share link. */
  liveShareIds?: Set<string>
  /** When it returns true for a row, an "Edit" action is shown that deep-links
   *  straight into the detail page's edit mode (?edit=1). */
  canEdit?: (id: string) => boolean
  /** Desktop card-grid column count (1/2/3). Phones are always single column. */
  cardCols?: CardCols
  /** localStorage key this section's column sort is remembered under. Must be
   *  distinct per section — they don't share a column set. */
  sortStorageKey: string
  /** The viewing user's own auth id — lets the Owner cell read "You" instead
   *  of the viewer's own name. */
  viewerId?: string | null
  /** Renders the per-row Assign / Take control in the actions cell (owner feature). */
  renderAssign?: (row: IncidentRow) => React.ReactNode
  /** Server-computed (Date.now()) — never derive from the device clock here,
   *  or the server HTML and the device clock can disagree and fail hydration. */
  now: number
}

export default function IncidentTable({
  rows, showResolved, view,
  selectable = false,
  isSelected,
  onToggle,
  onTogglePage,
  onView,
  onPreview,
  onOrderChange,
  liveShareIds,
  canEdit,
  cardCols = 2,
  sortStorageKey,
  viewerId,
  renderAssign,
  now,
}: Props) {
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState<number>(DEFAULT_PAGE_SIZE)
  // Sort state is per-table-instance on purpose: the three sections show
  // different columns (Open Days vs Resolved On / Days Before Closed), so one
  // shared sort would be meaningless — or inert — in at least one of them.
  // Each therefore persists under its own storage key.
  const sortableColumns = SORT_COLUMNS.filter(
    (c) => !(c.activeOnly && showResolved) && !(c.resolvedOnly && !showResolved),
  )
  const [sort, setSort] = useTableSort(
    sortStorageKey,
    (key) => sortableColumns.some((c) => c.key === key),
  )
  // Three IncidentTables share a page, so the card-view Sort control needs an
  // id unique per instance or its <label> would point at the first one.
  const sortSelectId = useId()

  // Sort the WHOLE section, then slice. Sorting the page instead would reorder
  // only the ten rows on screen while implying the whole set was ordered.
  const sortedRows = useMemo(
    () => sortIncidents(rows, sort, { resolved: showResolved, now }),
    [rows, sort, showResolved, now],
  )

  // Content key, so a re-render with the same order does not re-report.
  const sortedIdKey = sortedRows.map((r) => r.id).join('|')
  useEffect(() => {
    onOrderChange?.(sortedIdKey === '' ? [] : sortedIdKey.split('|'))
  }, [sortedIdKey, onOrderChange])

  const totalPages = Math.max(1, Math.ceil(sortedRows.length / pageSize))
  const safePage = Math.min(page, totalPages)
  const start = (safePage - 1) * pageSize
  const pageRows = sortedRows.slice(start, start + pageSize)

  // A new sort re-shuffles the whole set, so staying on page 4 would drop the
  // reader somewhere arbitrary. Toggling the same column flips direction.
  function toggleSort(key: IncidentSortKey) {
    setSort(sort && sort.key === key
      ? { key, dir: sort.dir === 'asc' ? 'desc' : 'asc' }
      : { key, dir: DEFAULT_DIR[key] })
    setPage(1)
  }

  // Bound once per render so the header cells below stay terse. SortTh itself
  // lives at module scope — see the note on its definition.
  const sortTh = (
    sortKey: IncidentSortKey,
    label: string,
    opts?: { className?: string; display?: React.ReactNode },
  ) => (
    <SortTh sortKey={sortKey} sort={sort} onToggle={toggleSort}
      label={label} display={opts?.display} className={opts?.className} />
  )

  // Compute header checkbox state from the VISIBLE page so page 2+ reflects
  // only the rows currently on screen (not the whole section).
  const pageIds = pageRows.map((r) => r.id)
  const allOnPageSelected = pageIds.length > 0 && pageIds.every((id) => isSelected?.(id) ?? false)
  const someOnPageSelected = !allOnPageSelected && pageIds.some((id) => isSelected?.(id) ?? false)

  // Col counts for empty state colspan
  // Active:   #, Code, Detachment, Type, Date of Incident, Date Reported, Open Days, SA, Owner, →  = 10
  // Resolved: #, Code, Detachment, Type, Date of Incident, Date Reported, Resolved On, Days Before Closed, SA, Owner, → = 11
  const colCount = (showResolved ? 11 : 10) + (selectable ? 1 : 0)

  return (
    <div>
      {view === 'cards' ? (
        <>
        {/* Cards have no column headers to click, so the same sort keys are
            offered as a dropdown — otherwise sorting would silently be a
            desktop-only feature. */}
        <div className="flex items-center justify-end gap-2 mb-2 text-xs text-gray-500">
          <label htmlFor={`${sortSelectId}-key`}>Sort by</label>
          <select
            id={`${sortSelectId}-key`}
            value={sort ? `${sort.key}:${sort.dir}` : ''}
            onChange={(e) => {
              const raw = e.target.value
              if (!raw) { setSort(null); setPage(1); return }
              const [key, dir] = raw.split(':')
              setSort({ key, dir: dir === 'asc' ? 'asc' : 'desc' })
              setPage(1)
            }}
            className={cn(TAP_SELECT_MD, 'border border-gray-200 rounded-lg px-2 py-1 focus:outline-none focus:ring-2 focus:ring-blue-500')}
          >
            <option value="">Default (newest incident first)</option>
            {sortableColumns.map((c) => (
              <optgroup key={`${c.key}-${c.label}`} label={c.label}>
                <option value={`${c.key}:asc`}>{c.label} — {ASC_HINT[c.key]}</option>
                <option value={`${c.key}:desc`}>{c.label} — {DESC_HINT[c.key]}</option>
              </optgroup>
            ))}
          </select>
        </div>
        <IncidentCards pageRows={pageRows} start={start} showResolved={showResolved}
          selectable={selectable}
          isSelected={isSelected}
          onToggle={onToggle}
          onView={onView}
          onPreview={onPreview}
          liveShareIds={liveShareIds}
          canEdit={canEdit}
          cardCols={cardCols}
          viewerId={viewerId}
          renderAssign={renderAssign}
          now={now} />
        </>
      ) : (
      <div className="bg-white rounded-xl border border-gray-200 overflow-auto overscroll-contain shadow-sm max-h-[70dvh]">
        <table className="w-full text-sm border-collapse">
          <thead className="sticky top-0 z-10 [&_th]:bg-gray-50 [&_th]:shadow-[inset_0_-1px_0_#e5e7eb]">
            <tr>
              {selectable && (
                <th className="px-3 py-3 w-8">
                  <label className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center')}>
                    {/* tap-ok: native checkbox — the wrapping <label> is a real 44x44 box and forwards the tap */}
                    <input
                      type="checkbox"
                      aria-label="Select all rows in this section"
                      aria-checked={allOnPageSelected ? 'true' : someOnPageSelected ? 'mixed' : 'false'}
                      ref={(el) => { if (el) el.indeterminate = !allOnPageSelected && someOnPageSelected }}
                      checked={allOnPageSelected}
                      onChange={(e) => onTogglePage?.(pageIds, e.target.checked)}
                      className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500 align-middle"
                    />
                  </label>
                </th>
              )}
              {sortTh('incidentRef', 'Ref', { className: 'whitespace-nowrap' })}
              {sortTh('risk', 'Risk Code', { className: 'whitespace-nowrap' })}
              {sortTh('detachment', 'Detachment')}
              {sortTh('incidentType', 'Incident Type', { className: 'whitespace-nowrap' })}
              {sortTh('incidentDate', 'Date of Incident', { className: 'whitespace-nowrap' })}
              {sortTh('reportedAt', 'Date Reported', { className: 'whitespace-nowrap' })}
              {!showResolved && sortTh('days', 'Open Days', { className: 'whitespace-nowrap' })}
              {showResolved && sortTh('resolvedAt', 'Resolved On', { className: 'whitespace-nowrap' })}
              {showResolved && sortTh('days', 'Days Before Closed', { className: 'leading-tight', display: <>Days Before<br/>Closed</> })}
              {sortTh('saName', 'Security Assistant', { className: 'leading-tight', display: <>Security<br/>Assistant</> })}
              {sortTh('owner', 'Owner', { className: 'whitespace-nowrap' })}
              <th scope="col" className="px-3 py-3 text-right text-xs font-semibold text-gray-600 w-24">Actions</th>
            </tr>
          </thead>
          <tbody>
            {pageRows.length > 0
              ? pageRows.map((inc, i) => {
                  const cat = inc.risk_category as RiskCategory
                  const days = showResolved
                    ? daysBetween(inc.created_at, now, inc.resolved_at ?? undefined)
                    : daysBetween(inc.created_at, now)
                  const checked = selectable ? (isSelected?.(inc.id) ?? false) : false
                  return (
                    <tr key={inc.id} className={`hover:bg-gray-50/60 transition-colors group ${checked ? 'bg-blue-50/40' : ''}`}>
                      {selectable && (
                        <td className="px-3 py-3 border-b border-gray-100" onClick={(e) => e.stopPropagation()}>
                          <label className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center')}>
                            {/* tap-ok: native checkbox — the wrapping <label> is a real 44x44 box and forwards the tap; the parent <td> already stops propagation */}
                            <input
                              type="checkbox"
                              aria-label={`Select incident ${inc.incident_ref ?? inc.id}`}
                              checked={checked}
                              onClick={(e) => onToggle?.(inc.id, { shift: (e as React.MouseEvent).shiftKey })}
                              onChange={() => { /* handled in onClick to capture shiftKey */ }}
                              className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500 align-middle"
                            />
                          </label>
                        </td>
                      )}
                      {/* The reference number, not a running index — this is
                          what people quote in email and on the phone. The
                          "N–M of T" line under the table still gives position. */}
                      <td className="px-3 py-3 border-b border-gray-100 text-xs text-gray-600 tabular-nums whitespace-nowrap">
                        {inc.incident_ref ?? <span className="text-gray-300">—</span>}
                      </td>
                      <td className="px-3 py-3 border-b border-gray-100">
                        <div className="flex items-center gap-2 whitespace-nowrap">
                          <span className={`w-2.5 h-2.5 rounded-full flex-shrink-0 ${RISK_DOT[cat]}`} />
                          <span className="text-xs text-gray-700 font-medium">{CODE_LABEL[cat]}</span>
                        </div>
                      </td>
                      <td className="px-3 py-3 border-b border-gray-100 text-xs text-gray-600">
                        {inc.detachments?.name ?? '—'}
                      </td>
                      <td className="px-3 py-3 border-b border-gray-100 text-xs text-gray-800">
                        {inc.incident_type ?? <span className="text-gray-400">—</span>}
                      </td>
                      <DateCell iso={inc.incident_date} now={now} flagFuture />
                      <DateCell iso={inc.created_at} now={now} />
                      {/* Active only: Open Days */}
                      {!showResolved && <DaysCell days={days} resolved={false} />}
                      {/* Resolved only: Resolved On + Closed After Reporting */}
                      {showResolved && (
                        inc.resolved_at
                          ? <DateCell iso={inc.resolved_at} now={now} />
                          : <td className="px-3 py-3 border-b border-gray-100 text-xs text-gray-400">—</td>
                      )}
                      {showResolved && <DaysCell days={days} resolved={true} />}
                      <td className="px-3 py-3 border-b border-gray-100 text-xs text-gray-600 whitespace-nowrap">
                        {inc.security_assistants?.full_name ?? '—'}
                      </td>
                      <td className="px-3 py-3 border-b border-gray-100 text-xs text-gray-600 whitespace-nowrap">
                        {ownerCell(inc, viewerId)}
                      </td>
                      <td className="px-3 py-3 border-b border-gray-100">
                        <div className="flex items-center justify-end gap-3 whitespace-nowrap">
                          {liveShareIds?.has(inc.id) && <CiLiveLinkChip />}
                          {renderAssign?.(inc)}
                          {onPreview && (
                            <button
                              type="button"
                              onClick={() => onPreview(inc.id)}
                              className={cn(TAP_MD, 'inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-link transition-colors font-medium')}
                            >
                              Preview email
                            </button>
                          )}
                          {canEdit?.(inc.id) && (
                            <Link
                              href={`${BASE}/${inc.id}?edit=1`}
                              className={cn(TAP_MD, 'inline-flex items-center gap-1 text-xs text-gray-400 hover:text-blue-600 transition-colors font-medium')}
                            >
                              Edit
                            </Link>
                          )}
                          {onView ? (
                            <button
                              type="button"
                              onClick={() => onView(inc.id)}
                              className={cn(TAP_MD, 'inline-flex items-center gap-1 text-xs text-gray-500 hover:text-blue-600 transition-colors font-medium')}
                            >
                              View
                            </button>
                          ) : (
                            <Link
                              href={`${BASE}/${inc.id}`}
                              className={cn(TAP_MD, 'inline-flex items-center gap-1 text-xs text-gray-400 group-hover:text-blue-600 transition-colors font-medium')}
                            >
                              View →
                            </Link>
                          )}
                        </div>
                      </td>
                    </tr>
                  )
                })
              : (
                <tr>
                  <td colSpan={colCount} className="px-4 py-8 text-center text-gray-400 text-sm">
                    {showResolved ? 'No resolved incidents yet.' : 'No active incidents.'}
                  </td>
                </tr>
              )
            }
          </tbody>
        </table>
      </div>
      )}

      {/* Pagination */}
      <div className="flex flex-wrap items-center justify-between gap-3 mt-3 px-1 text-xs text-gray-500">
        <p>
          {rows.length === 0 ? '0' : `${start + 1}–${Math.min(start + pageSize, rows.length)}`} of {rows.length}
        </p>
        <div className="flex items-center gap-2">
          <label>Rows per page</label>
          <select
            value={pageSize}
            onChange={(e) => { setPageSize(Number(e.target.value)); setPage(1) }}
            className={cn(TAP_SELECT_MD, 'border border-gray-200 rounded-lg px-2 py-1 focus:outline-none focus:ring-2 focus:ring-blue-500')}
          >
            {PAGE_SIZE_OPTIONS.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
          <button
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            disabled={safePage === 1}
            className={cn(TAP_MD, 'px-3 py-1 rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors')}
          >
            ← Prev
          </button>
          <span className="tabular-nums">Page {safePage} of {totalPages}</span>
          <button
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            disabled={safePage >= totalPages}
            className={cn(TAP_MD, 'px-3 py-1 rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors')}
          >
            Next →
          </button>
        </div>
      </div>
    </div>
  )
}

// ---------- Card view (mobile-first; also used on desktop when toggled) ----------
// Mirrors the table columns as a stacked card so a phone never needs to scroll
// a wide table sideways. Same pagination drives both views.

function daysBadgeClass(days: number, resolved: boolean): string {
  return resolved
    ? days <= 3 ? 'text-emerald-700 bg-emerald-50 border-emerald-200'
      : days <= 7 ? 'text-orange-600 bg-orange-50 border-orange-200'
      : 'text-red-600 bg-red-50 border-red-200'
    : days >= 8 ? 'text-red-600 bg-red-50 border-red-200'
      : days >= 4 ? 'text-orange-600 bg-orange-50 border-orange-200'
      : 'text-gray-600 bg-gray-50 border-gray-200'
}

function IncidentCards({ pageRows, start, showResolved, selectable, isSelected, onToggle, onView, onPreview, liveShareIds, canEdit, cardCols = 2, viewerId, renderAssign, now }: {
  pageRows: IncidentRow[]; start: number; showResolved: boolean
  selectable?: boolean
  isSelected?: (id: string) => boolean
  onToggle?: (id: string, opts?: { shift?: boolean }) => void
  onView?: (id: string) => void
  onPreview?: (id: string) => void
  liveShareIds?: Set<string>
  canEdit?: (id: string) => boolean
  cardCols?: CardCols
  viewerId?: string | null
  renderAssign?: (row: IncidentRow) => React.ReactNode
  now: number
}) {
  if (pageRows.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-gray-200 bg-white px-4 py-10 text-center text-sm text-gray-400">
        {showResolved ? 'No resolved incidents yet.' : 'No active incidents.'}
      </div>
    )
  }
  return (
    <div className={`grid grid-cols-1 ${CARD_GRID_CLASS[cardCols]} gap-3`}>
      {pageRows.map((inc, i) => (
        <IncidentCard key={inc.id} inc={inc} index={start + i + 1} showResolved={showResolved}
          selectable={selectable}
          selected={isSelected ? isSelected(inc.id) : false}
          onToggle={(e) => onToggle?.(inc.id, { shift: e?.shiftKey })}
          onView={onView}
          onPreview={onPreview}
          linkLive={liveShareIds?.has(inc.id) ?? false}
          canEdit={canEdit}
          viewerId={viewerId}
          renderAssign={renderAssign}
          now={now} />
      ))}
    </div>
  )
}

function IncidentCard({ inc, index, showResolved, selectable, selected, onToggle, onView, onPreview, linkLive, canEdit, viewerId, renderAssign, now }: {
  inc: IncidentRow; index: number; showResolved: boolean
  selectable?: boolean; selected?: boolean; onToggle?: (e?: React.MouseEvent) => void
  onView?: (id: string) => void; onPreview?: (id: string) => void; linkLive?: boolean
  canEdit?: (id: string) => boolean
  viewerId?: string | null
  renderAssign?: (row: IncidentRow) => React.ReactNode
  now: number
}) {
  const cat = inc.risk_category as RiskCategory
  const days = showResolved
    ? daysBetween(inc.created_at, now, inc.resolved_at ?? undefined)
    : daysBetween(inc.created_at, now)
  const badge = showResolved
    ? (days === 0 ? 'Closed same day' : `Closed in ${fmtDays(days)}`)
    : `Open ${fmtDays(days)}`
  const showEdit = canEdit?.(inc.id) ?? false

  // The card body is one big clickable surface (quick-look / open). Actions live
  // in a footer OUTSIDE that surface so an Edit link isn't illegally nested
  // inside the body's <button>/<Link>.
  const bodyClass = `group flex flex-col rounded-t-lg bg-white p-3 text-left w-full transition-colors hover:bg-blue-50/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 ${selectable ? 'pl-8' : ''}`
  const body = (
    <>
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-gray-600">
          <span className={`w-2 h-2 rounded-full flex-shrink-0 ${RISK_DOT[cat]}`} />
          {CODE_LABEL[cat]}
        </span>
        <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-full border whitespace-nowrap ${daysBadgeClass(days, showResolved)}`}>
          {badge}
        </span>
      </div>
      <p className="mt-1 text-sm font-semibold text-gray-900 leading-tight">
        {inc.incident_type ?? <span className="text-gray-400">—</span>}
      </p>
      <div className="mt-1.5 space-y-0.5 text-[11px]">
        <CardField label="Incident" value={`${fmtDate(inc.incident_date).date} · ${fmtDate(inc.incident_date).time}`}
          suffix={isFutureDated(inc.incident_date, now) ? <FutureDateChip /> : null} />
        <CardField label="Reported" value={`${fmtDate(inc.created_at).date} · ${fmtDate(inc.created_at).time}`} />
        {showResolved && (
          <CardField label="Resolved" value={inc.resolved_at ? `${fmtDate(inc.resolved_at).date} · ${fmtDate(inc.resolved_at).time}` : '—'} />
        )}
        <CardField label="Detachment" value={inc.detachments?.name ?? '—'} />
        <CardField label="SA" value={inc.security_assistants?.full_name ?? '—'} />
        <CardField label="Owner" value={ownerCell(inc, viewerId)} />
      </div>
    </>
  )
  const clickableBody = onView
    ? <button type="button" onClick={() => onView(inc.id)} className={cn(TAP_MD, bodyClass)}>{body}</button>
    : <Link href={`${BASE}/${inc.id}`} className={cn(TAP_MD, bodyClass)}>{body}</Link>

  const actionCls = 'text-[11px] font-medium text-gray-400 hover:text-blue-600 transition-colors'
  const containerClass = `relative flex flex-col overflow-hidden rounded-lg border bg-white shadow-sm transition-colors hover:border-blue-300 ${selected ? 'border-blue-400 ring-1 ring-blue-300' : 'border-gray-200'}`

  return (
    <div className={containerClass}>
      {selectable && (
        <label
          className={cn(TAP_ICON_MD, 'absolute left-2 top-3 z-10 inline-flex items-center justify-center')}
          onClick={(e) => e.stopPropagation()}
        >
          {/* tap-ok: card checkbox — the wrapping <label> is a real 44x44 box positioned over the card's corner; in select mode this corner selects instead of opening the card (intended, same trade as the table's row/header checkboxes) */}
          <input
            type="checkbox"
            aria-label={`Select incident ${inc.incident_ref ?? inc.id}`}
            checked={!!selected}
            onClick={(e) => { e.stopPropagation(); onToggle?.(e) }}
            onChange={() => { /* handled in onClick to capture shiftKey */ }}
            className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
          />
        </label>
      )}
      {clickableBody}
      <div className="flex items-center justify-between border-t border-gray-100 px-3 py-1.5">
        <div className="flex items-center gap-1.5">
          {/* Reference number where the running index used to be — same reason
              as the table's Ref column. Falls back to the position when an
              older row has no ref on file. */}
          <span className="text-[10px] text-gray-400 tabular-nums">{inc.incident_ref ?? `#${index}`}</span>
          {linkLive && <CiLiveLinkChip />}
        </div>
        <div className="flex items-center gap-3">
          {renderAssign?.(inc)}
          {onPreview && (
            <button type="button" onClick={() => onPreview(inc.id)} className={cn(TAP_MD, actionCls)}>Preview email</button>
          )}
          {showEdit && (
            <Link href={`${BASE}/${inc.id}?edit=1`} className={cn(TAP_MD, 'block', actionCls)}>Edit</Link>
          )}
          {onView ? (
            <button type="button" onClick={() => onView(inc.id)} className={cn(TAP_MD, actionCls)}>View</button>
          ) : (
            <Link href={`${BASE}/${inc.id}`} className={cn(TAP_MD, 'block', actionCls)}>View →</Link>
          )}
        </div>
      </div>
    </div>
  )
}

function CardField({ label, value, suffix }: { label: string; value: string; suffix?: React.ReactNode }) {
  return (
    <div className="flex items-baseline gap-1 min-w-0">
      <span className="text-gray-400 shrink-0">{label}</span>
      <span className="text-gray-700 truncate">{value}</span>
      {suffix}
    </div>
  )
}
