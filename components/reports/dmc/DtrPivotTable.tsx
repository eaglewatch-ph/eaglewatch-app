'use client'

import { useRouter, useSearchParams } from 'next/navigation'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { useUrlParams } from '@/lib/use-url-params'
import { useTransition, useState, useMemo, useEffect, Fragment } from 'react'
import { removeAddedGuard } from '@/lib/dmc-add-guard'
import { addDays } from '@/lib/dmc-period'
import EditCellModal from './EditCellModal'
import SoundoffCellCard, { type DtrSoundoffSurface } from './SoundoffCellCard'
import DarConflictPanel, { type DarConflictTarget } from './DarConflictPanel'
import { DmcNewSoundoffsBanner } from './DmcNewSoundoffsBanner'
import AddGuardToDmcModal from '@/components/reports/AddGuardToDmcModal'
import type { DmcPoolGuard } from '@/lib/dmc/guard-pool'
import { ScrollHintRow } from '@/components/ui/ScrollHintRow'
import { download } from '@/lib/share-or-download'
import { escapeCsvCell } from '@/lib/csv'
import { TAP_MD, TAP_SELECT_MD, TAP_CELL_MD } from '@/lib/ui/tap-target'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { formatDatePHT, formatShortDatePHT } from '@/lib/datetime/pht'
import { dtrCellMatchesStatusFilter, dtrCellNeedsAttention, dtrRowMatchesSearch } from '@/lib/dtr/status-filter'
import { CELL_SOURCE_BADGE, darHrefPath } from '@/lib/dmc/dar-source'
import { portalScopeHref } from '@/components/nav/portal-nav-config'
import { dtrRawExportHref } from '@/lib/dtr/raw-export-href'
import GroupChip from '@/components/store-groups/GroupChip'
import { formatShiftTimes } from '@/lib/dmc/shift-times-label'
import type { DmcDayCell as DayCell, DmcGuardRow as GuardRow, DmcDetachmentBlock as DetachmentBlock, DmcCellSoundoffIds } from '@/lib/dmc/cell-types'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { isOwnDtrCell } from '@/lib/dtr/own-record-text'
import { isNonWorkingStatus } from '@/lib/dtr/hours'
import { grandDayTotals, splitGuardsByShift, type ShiftSectionKey, type ShiftSectionRow } from './shift-sections'
import SupervisorDmcHeader from './SupervisorDmcHeader'
import SupervisorDmcTiles from './SupervisorDmcTiles'
import SupervisorDmcLegend from './SupervisorDmcLegend'
import { formatTotal } from '@/lib/dmc/supervisor-view'
import FilledShiftRow from './FilledShiftRow'
import DmcSiteChip from './DmcSiteChip'
import { ConfirmCleanDayButton, ConfirmCleanDialog, ConfirmCleanSiteButton, type CleanRequest } from './ConfirmClean'
import { siteCleanEntries } from '@/lib/dmc/clean-cell'
import DraftDmcButton from './DraftDmcButton'

type PayrollPeriod = { id: string; start: string; end: string }

type Stats = {
  totalGuards: number
  totalConfirmed: number
  totalExtensions: number
  unconfirmedCount: number
  needsAttentionCount: number
  editedCount: number
}

// Permission context for the SoundoffCellCard. Admin overrides everything;
// otherwise saDetachmentIds is the user's assigned detachments (used to
// authorise Edit/Delete/Create on cells in those detachments). userId lets
// the card recognise the original submitter as a third privileged actor.
export interface ViewerContext {
  userId: string
  isAdmin: boolean
  saDetachmentIds: string[]
  /**
   * The viewer's own employee ids (canonical uuids, plain strings across the RSC boundary; [] for an admin). A non-admin's cell on one of these gets no write buttons:
   * the server refuses them (#3259). A failed server lookup is [] (buttons shown, the server refuses).
   * All three pages that mount this table pass it (loaded by viewerOwnEmployeeIds).
   */
  ownEmployeeIds?: string[]
}

interface Props {
  detachmentBlocks: DetachmentBlock[]
  dates: string[]
  periodStart: string
  periodEnd: string
  payrollPeriods: PayrollPeriod[]
  stats: Stats
  confirmedDetachmentIds: string[]
  /**
   * In-scope detachment IDs for the realtime "new sound-offs" banner. When
   * provided, a TapToRefreshBanner counts new guard_soundoffs for these
   * detachments. Omit to disable the banner (e.g. the empty-state mount).
   */
  realtimeDetachmentIds?: string[]
  /**
   * Home-store ids (stores at the visible sites) for the same banner, so a new no-post Day-Off — which has no detachment — also lights
   * it (#3024). Pass only from pages whose loader shows those Day-Offs (McDonald's / Planet Sports DTR); omit elsewhere.
   */
  realtimeHomeStoreIds?: string[]
  saOptions: { id: string; name: string }[]
  currentSaFilter: string | null
  /**
   * Admin tier (`isAdminRole(roles)`), matching the server-side
   * `requireSAScope().isAdmin` that gates every write action. Drives the
   * period-lock override UI. Do NOT pass a broadened flag (supervisor etc.)
   * here — it renders write affordances the server will reject.
   */
  isAdmin: boolean
  /**
   * Whether to render the SA filter dropdown — a VIEW affordance, so callers
   * may broaden it beyond the admin tier (e.g. supervisors browsing the whole
   * client). Defaults to `isAdmin`.
   */
  showSaFilter?: boolean
  periodLocked?: boolean
  currentStatusFilter: string
  currentSearch: string
  revalidatePath: string
  dmcPrintUrl?: string
  /**
   * The raw-entries CSV route for THIS client (one row per dtr_entries row,
   * scoped by the server exactly like this page). Omit to hide the button.
   */
  rawExportUrl?: string
  viewer: ViewerContext
  /**
   * Which page's server gate the cell card's detail load (loadDtrCellSoundoffs) goes through:
   * 'reports-sa' on the McDonald's / Planet Sports DTR pages, 'supervisor-dmc' on the supervisors
   * portal. Required on purpose: the wrong one makes every click fail its authorization.
   */
  soundoffSurface: DtrSoundoffSurface
  /**
   * Detachments this viewer may edit the roster of (+ Add Guard, remove ×). Built by the page from
   * the SAME scope the roster actions enforce (lib/dmc/roster-scope.ts ↔ scopeError), so a viewer
   * who may only BROWSE a store (a supervisor-only user) never gets a button the server refuses.
   * Required on purpose: a forgotten prop must not silently show or hide the buttons.
   */
  rosterEditableDetachmentIds: string[]
  /**
   * Whether the viewer may RESOLVE a DAR / sound-off conflict (resolveDarConflict). Separate from
   * `dar.canAmendDates`, which is true on every date for any admin: an admin also needs
   * `canEditSection(access, 'manhour')`; a non-admin is admitted by the per-date coverage that
   * canAmendDates already encodes, so their page passes true. Required so a forgotten prop cannot
   * show or hide Resolve silently.
   */
  canResolveConflicts: boolean
  /** Set when the DAR sound-off comparisons could not be loaded for DAR-owned sites (shown as a notice; the grid itself still renders). */
  darNotice?: string | null
  /**
   * McDonald's DTR page only (opt-in; Planet Sports and the supervisors portal omit it and render exactly as before): a clicked cell's card /
   * modal gets a lazy "Store & compliance" section (loadDtrCellCompliance). The store-name shift label is driven by `block.shiftTimes`.
   */
  dtrCompliance?: boolean
  /** Supervisors portal DMC only (opt-in): each site is split into Day shift / Night shift sections (./shift-sections). */
  splitByShift?: boolean
  /**
   * Supervisors portal DMC only (opt-in; the McDonald's and Planet Sports DTR pages omit it and render exactly as before): "Filled DS / NS"
   * present / authorized rows in place of the "Auth" rows, the signed chip per site, a slim period bar, count tiles that are the filters, the
   * legend behind a button, and totals per day in the Grand Total row.
   */
  supervisorView?: boolean
  /** Supervisors portal only: today (PHT) as the server saw it. With `supervisorView`, turns on the "Confirm N clean" buttons. */
  today?: string
  /** Supervisors portal only: the DAR comparison could not be read, so no entry can be called clean. */
  darCompareFailed?: boolean
}

const STATUS_CHIPS: { id: string; label: string }[] = [
  { id: '', label: 'All' },
  { id: 'unconfirmed', label: 'Unconfirmed' },
  { id: 'extension', label: 'Extensions' },
  { id: 'flagged', label: 'Needs attention' },
  { id: 'edited', label: 'Edited' },
  { id: 'day_off', label: 'Day-off' },
]

const FLAG_LABEL: Record<string, string> = {
  missing_start: 'Missing start sound-off',
  missing_end: 'Missing end sound-off',
  mismatch: 'Hours mismatch',
  extension: 'Extension',
  undertime: 'Undertime',
  duplicate_soundoff: 'Duplicate sound-off',
  day_off_conflict: 'Day-off conflict',
}

const SECTION_LABEL: Record<ShiftSectionKey, string> = { DS: 'Day shift', NS: 'Night shift', none: 'No shift yet' }

// A day the guard worked under another section (split view): grid text and CSV value, plus the spoken / hover title.
const OTHER_SHIFT: Record<ShiftSectionKey, { text: string; title: string }> = {
  DS: { text: 'DS', title: 'Worked the day shift this day' },
  NS: { text: 'NS', title: 'Worked the night shift this day' },
  none: { text: '?', title: 'Worked with no shift recorded this day' },
}

function fmtDateHeader(iso: string) {
  const d = new Date(iso + 'T12:00:00Z')
  const day = d.getUTCDate()
  const dow = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'][d.getUTCDay()]
  return { day, dow }
}

// Bottom-left corner mark: where the hours came from (DAR / SO / M), or ≠ when a DAR-owned
// cell disagrees with the guard's sound-offs. The glyph is aria-hidden; the sr-only text says it.
// Contrast: slate-600 7.0:1+ and amber-800 4.6:1+ on white and on the amber/sky/purple/red tints.
function CellSourceMark({ cell }: { cell: NonNullable<DayCell> }) {
  const open = !!cell.darConflict?.open
  const badge = CELL_SOURCE_BADGE[cell.source]
  if (!open && !badge) return null
  return (
    <>
      <span
        aria-hidden
        className={open
          ? 'absolute bottom-0 left-0.5 text-[10px] leading-none font-sans font-bold text-amber-800'
          : 'absolute bottom-0 left-0.5 text-[8px] leading-none font-sans font-semibold text-slate-600'}
      >
        {open ? '≠' : badge!.text}
      </span>
      <span className="sr-only">{open ? 'DAR and sound-off disagree — tap to see both' : badge!.title}</span>
    </>
  )
}

/** "1 guard is on more than one DAR entry — fix it in the DAR:" (counts guards, not guard-days). */
function duplicateGuardsLabel(duplicates: { guardId: string }[]) {
  const n = new Set(duplicates.map((x) => x.guardId)).size
  return `${n} guard${n === 1 ? ' is' : 's are'} on more than one DAR entry — fix it in the DAR:`
}

// Amber status row under a DAR block's header (guards with no DAR entry / on two entries).
function DarWarningRow({ colSpan, children }: { colSpan: number; children: React.ReactNode }) {
  return (
    <tr className="border-t border-amber-200">
      <td colSpan={colSpan} className="px-3 py-1.5 bg-white">
        {/* The cell spans the whole table (~900px for 15 days). The inner box is what stays put: it
            sticks to the left edge of the scroller and is capped to the viewport, so the list wraps
            inside the phone screen instead of running off it. */}
        <div
          data-testid="dar-warning-box"
          role="status"
          className="sticky left-0 w-full max-w-[calc(100vw-4rem)] rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900"
        >
          {children}
        </div>
      </td>
    </tr>
  )
}

// Names link to the DAR when the viewer may amend that date; otherwise plain text.
function DarWarningItems({ items }: { items: { key: string; text: string; href: string | null }[] }) {
  return (
    <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
      {items.map((it) => (
        <li key={it.key}>
          {it.href
            ? <a href={it.href} className={`${TAP_MD} inline-flex items-center md:inline font-medium underline hover:text-amber-950`}>{it.text}</a>
            : <span>{it.text}</span>}
        </li>
      ))}
    </ul>
  )
}

function authBadge(authByDate: Record<string, { ds: number; ns: number }>, dates: string[]): string {
  const totals = dates.map((d) => (authByDate[d]?.ds ?? 0) + (authByDate[d]?.ns ?? 0))
  if (totals.length === 0) return 'Auth: —'
  const min = Math.min(...totals), max = Math.max(...totals)
  return min === max ? `Auth: ${min}/day` : `Auth: ${min}–${max}/day`
}

function fmtPeriod(start: string, end: string) {
  const s = new Date(start + 'T12:00:00Z')
  const e = new Date(end + 'T12:00:00Z')
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  if (s.getUTCMonth() === e.getUTCMonth()) {
    return `${months[s.getUTCMonth()]} ${s.getUTCDate()}–${e.getUTCDate()}, ${s.getUTCFullYear()}`
  }
  return `${months[s.getUTCMonth()]} ${s.getUTCDate()} – ${months[e.getUTCMonth()]} ${e.getUTCDate()}, ${e.getUTCFullYear()}`
}

/** `split`: the shift-section export, where an absent / leave day sits on both of a rotating guard's lines and in neither total. */
function csvDayValue(g: GuardRow, date: string, split = false): string {
  const cell = g.days[date]
  if (!cell) return g.blankDays?.[date] === 'off' ? 'Off' : 'x'
  if (cell.status === 'day_off') return 'D'
  if (split && isNonWorkingStatus(cell.status)) return 'x' // any hours left on the row are stale
  return cell.hours != null ? String(cell.hours) : 'x'
}

function exportCsv(detachmentBlocks: DetachmentBlock[], dates: string[], splitByShift: boolean) {
  const rows: string[][] = []
  const header = ['Branch', ...(splitByShift ? ['Shift'] : []), 'Guard', ...dates.map((d) => d.slice(-2)), 'Total Hrs']
  rows.push(header)
  for (const block of detachmentBlocks) {
    if (!splitByShift) {
      for (const g of block.guards) {
        rows.push([block.detachmentName, g.guardName, ...dates.map((d) => csvDayValue(g, d)), String(g.totalHours)])
      }
      continue
    }
    // One line per section row: each carries only that shift's hours, so the column still sums to the true total.
    for (const { key, rows: sectionRows } of splitGuardsByShift(block.guards, dates)) {
      for (const { guard, otherShift, totalHours } of sectionRows) {
        const days = dates.map((d) => (otherShift[d] ? OTHER_SHIFT[otherShift[d]].text : csvDayValue(guard, d, true)))
        rows.push([block.detachmentName, key === 'none' ? '' : key, guard.guardName, ...days, String(totalHours)])
      }
    }
  }
  const csv = rows.map((r) => r.map((c) => escapeCsvCell(c)).join(',')).join('\n')
  const blob = new Blob([csv], { type: 'text/csv' })
  download(blob, 'dtr-export.csv')
}

// One predicate shared with the raw-entries export route (lib/dtr/status-filter.ts).
const cellMatchesStatusFilter = dtrCellMatchesStatusFilter

export default function DtrPivotTable({
  detachmentBlocks,
  dates,
  periodStart,
  periodEnd,
  payrollPeriods,
  stats,
  confirmedDetachmentIds,
  realtimeDetachmentIds,
  realtimeHomeStoreIds,
  saOptions,
  currentSaFilter,
  isAdmin,
  showSaFilter = isAdmin,
  periodLocked = false,
  currentStatusFilter,
  currentSearch,
  revalidatePath,
  dmcPrintUrl,
  rawExportUrl,
  viewer,
  soundoffSurface,
  rosterEditableDetachmentIds,
  canResolveConflicts,
  darNotice,
  dtrCompliance = false,
  splitByShift = false,
  supervisorView = false,
  today,
  darCompareFailed = false,
}: Props) {
  // Non-admins lose write access on closed periods; admins keep access but
  // see a warning chip so they know they're acting on a billed period.
  const writesLocked = periodLocked && !isAdmin
  const rosterEditable = useMemo(() => new Set(rosterEditableDetachmentIds), [rosterEditableDetachmentIds])
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const searchParams = useSearchParams()
  const { writeParams } = useUrlParams()
  const [isPending, startTransition] = useTransition()
  const [confirmMsg, setConfirmMsg] = useState<string | null>(null)
  // Remove-guard confirm. Its own transition (the page's isPending is shared with the period
  // controls). The target stays in state after close so the copy never blanks mid-animation;
  // 'open' is the separate boolean that drives the dialog.
  const [removeOpen, setRemoveOpen] = useState(false)
  const [removeTarget, setRemoveTarget] = useState<{ id: string; guardName: string } | null>(null)
  const [isRemoving, startRemove] = useTransition()
  const [search, setSearch] = useState(currentSearch)
  const [debouncedSearch, setDebouncedSearch] = useState(currentSearch)
  const [expandedSAs, setExpandedSAs] = useState<Set<string>>(new Set())
  const [pendingStatus, setPendingStatus] = useState<string>(currentStatusFilter)

  useEffect(() => { setPendingStatus(currentStatusFilter) }, [currentStatusFilter])

  // Debounce search input — only apply to the filter after 300ms idle
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 300)
    return () => clearTimeout(t)
  }, [search])
  const [editTarget, setEditTarget] = useState<
    | { mode: 'edit'; entryId: string; guardId: string; detachmentId: string; storeId: string | null; timeIn: string | null; timeOut: string | null; editedAt: string | null; rev: number | null; guardName: string; workDate: string; currentHours: number | null; currentStatus: string; currentShift: 'DS' | 'NS' | null; currentConfirmed: boolean; currentManuallyEdited: boolean }
    | { mode: 'create'; guardId: string; guardName: string; detachmentId: string; workDate: string; shift?: 'DS' | 'NS' }
    | null
  >(null)
  const [cardTarget, setCardTarget] = useState<{
    entryId: string
    storeId: string | null
    guardId: string
    detachmentId: string
    guardName: string
    workDate: string
    detachmentName: string
    flagType: string | null
    confirmed: boolean
    manuallyEdited: boolean
    dtrStatus: string
    timeIn: string | null
    timeOut: string | null
    hours: number | null
    editedAt: string | null
    rev: number | null
    isExtension: boolean
    soundoffIds: DmcCellSoundoffIds
    darHref?: string | null
    darOwned?: boolean
  } | null>(null)
  const [conflictTarget, setConflictTarget] = useState<DarConflictTarget | null>(null)
  // Stays set after close so the dialog's text never blanks mid-animation.
  const [cleanRequest, setCleanRequest] = useState<CleanRequest | null>(null)
  // Counted over ALL of a site's guards, never the ones the search or filter kept, and only for sites the viewer may edit.
  const cleanBySite = useMemo(() => {
    const bySite = new Map<string, ReturnType<typeof siteCleanEntries>>()
    if (!supervisorView || !today || writesLocked || darCompareFailed) return bySite
    for (const b of detachmentBlocks) {
      if (rosterEditable.has(b.detachmentId)) bySite.set(b.detachmentId, siteCleanEntries(b.guards, dates, today, (id) => isOwnDtrCell(viewer, id)))
    }
    return bySite
  }, [supervisorView, today, writesLocked, darCompareFailed, detachmentBlocks, rosterEditable, dates, viewer])
  const [addGuardFor, setAddGuardFor] = useState<
    | { detachmentId: string; detachmentName: string; clientGuardPool: DmcPoolGuard[]; existingGuardIds: string[] }
    | null
  >(null)

  function navigate(params: Record<string, string | null>) {
    startTransition(() => {
      writeParams((sp) => {
        for (const [k, v] of Object.entries(params)) {
          if (v === null || v === '') sp.delete(k)
          else sp.set(k, v)
        }
      }, { push: true })
    })
  }

  function handlePeriodSelect(e: React.ChangeEvent<HTMLSelectElement>) {
    const p = payrollPeriods.find((pp) => pp.id === e.target.value)
    if (p) {
      setCustomFrom(p.start)
      setCustomTo(p.end)
      navigate({ periodStart: p.start, periodEnd: p.end })
    }
  }

  const [customFrom, setCustomFrom] = useState(periodStart)
  const [customTo, setCustomTo] = useState(periodEnd)

  // Keep date inputs in sync with URL-driven period
  useEffect(() => { setCustomFrom(periodStart) }, [periodStart])
  useEffect(() => { setCustomTo(periodEnd) }, [periodEnd])

  function validateHalfMonth(from: string, to: string): string | null {
    if (!from || !to) return 'Pick both dates'
    if (from > to) return 'From must be on or before To'
    const f = new Date(from + 'T00:00:00Z').getTime()
    const t = new Date(to + 'T00:00:00Z').getTime()
    const days = Math.round((t - f) / 86400000) + 1
    if (days !== 15 && days !== 16) return `Range must be exactly 15 or 16 days (got ${days})`
    return null
  }
  const customError = (customFrom !== periodStart || customTo !== periodEnd)
    ? validateHalfMonth(customFrom, customTo)
    : null

  function applyCustomRange() {
    const err = validateHalfMonth(customFrom, customTo)
    if (err) return
    navigate({ periodStart: customFrom, periodEnd: customTo })
  }

  // Mass confirm/unconfirm has been removed in favour of per-cell action
  // through the EditCellModal. Forces the SA to open each cell, eyeball the
  // hours/shift/flag, and click Confirm — no accidental sweeping.


  // Filter blocks/cells by search + status chip
  // Part D: show empty blocks when no filter is active so "+ Add Guard" is reachable
  const filtered = useMemo(() => {
    const q = debouncedSearch.toLowerCase()
    return detachmentBlocks
      .map((b) => {
        const guards = b.guards.filter((g) => {
          // Branch name, group label or guard name — shared with the raw-entries export.
          if (!dtrRowMatchesSearch(q, { detachmentName: b.detachmentName, groupLabel: b.groupLabel, guardName: g.guardName })) return false
          if (currentStatusFilter) {
            return dates.some((d) => cellMatchesStatusFilter(g.days[d], currentStatusFilter))
          }
          return true
        })
        return { ...b, guards, totalHours: guards.reduce((acc, g) => acc + g.totalHours, 0) }
      })
      .filter((b) => b.guards.length > 0 || (!q && !currentStatusFilter))
  }, [detachmentBlocks, debouncedSearch, currentStatusFilter, dates])

  // Visible-scope summary for the Confirm All button. Reflects current SA /
  // status / search filters so the (N) shown matches what the user sees,
  // not the global totals that include hidden branches.
  const visibleScope = useMemo(() => {
    let unconfirmed = 0
    let flaggedUnconfirmed = 0
    for (const b of filtered) {
      for (const g of b.guards) {
        for (const d of dates) {
          const c = g.days[d]
          if (!c || c.confirmed || c.readOnly) continue
          unconfirmed++
          if (dtrCellNeedsAttention(c)) flaggedUnconfirmed++
        }
      }
    }
    return { unconfirmed, flaggedUnconfirmed }
  }, [filtered, dates])

  // When in SA-grouped mode, collapse groups by default. Compute per-SA summary.
  const saGrouped = filtered.some((b) => b.primarySa !== null)
  const saStats = useMemo(() => {
    if (!saGrouped) return new Map<string, { branches: number; guards: number; unconfirmed: number; flagged: number; extensions: number }>()
    const m = new Map<string, { branches: number; guards: number; unconfirmed: number; flagged: number; extensions: number }>()
    for (const b of filtered) {
      const key = b.primarySa ?? 'Unassigned'
      const agg = m.get(key) ?? { branches: 0, guards: 0, unconfirmed: 0, flagged: 0, extensions: 0 }
      agg.branches += 1
      agg.guards += b.guards.length
      for (const g of b.guards) {
        for (const d of dates) {
          const c = g.days[d]
          if (!c || c.readOnly) continue
          if (!c.confirmed) agg.unconfirmed += 1
          if (dtrCellNeedsAttention(c)) agg.flagged += 1
          if (c.isExtension) agg.extensions += 1
        }
      }
      m.set(key, agg)
    }
    return m
  }, [filtered, saGrouped, dates])

  function toggleSa(sa: string) {
    setExpandedSAs((prev) => {
      const next = new Set(prev)
      if (next.has(sa)) next.delete(sa); else next.add(sa)
      return next
    })
  }

  const allSaKeys = useMemo(
    () => [...new Set(filtered.map((b) => b.primarySa).filter((x): x is string => !!x))],
    [filtered],
  )
  const allExpanded = allSaKeys.length > 0 && allSaKeys.every((s) => expandedSAs.has(s))
  function toggleAllSas() {
    setExpandedSAs(allExpanded ? new Set() : new Set(allSaKeys))
  }

  // If the user is searching, auto-treat matching SA groups as expanded so results are visible.
  const effectiveExpandedSAs = useMemo(() => {
    if (!saGrouped || !debouncedSearch) return expandedSAs
    const out = new Set(expandedSAs)
    for (const b of filtered) if (b.primarySa) out.add(b.primarySa)
    return out
  }, [saGrouped, debouncedSearch, expandedSAs, filtered])

  // Build "needs attention" queue from raw data (before status filter)
  const attentionQueue = useMemo(() => {
    const items: { block: DetachmentBlock; guard: GuardRow; date: string; cell: DayCell }[] = []
    for (const b of detachmentBlocks) {
      for (const g of b.guards) {
        for (const d of dates) {
          const c = g.days[d]
          if (c && !c.readOnly && dtrCellNeedsAttention(c)) items.push({ block: b, guard: g, date: d, cell: c })
        }
      }
    }
    return items
  }, [detachmentBlocks, dates])

  const grandTotal = filtered.reduce((acc, b) => acc + b.totalHours, 0)
  const dayTotals = supervisorView ? grandDayTotals(filtered, dates) : {}
  const total = (n: number) => (supervisorView ? formatTotal(n) : n)
  const selectedPeriodId = payrollPeriods.find((p) => p.start === periodStart && p.end === periodEnd)?.id ?? ''

  function onSearchBlur() {
    if (search !== currentSearch) navigate({ q: search || null })
  }

  // The DAR page for one date, keeping the portal scope (det/dets/sup/client/view) of the page we are on.
  const darHref = (date: string, det: string, guardId: string | null) =>
    portalScopeHref(darHrefPath(date), Object.fromEntries(searchParams.entries()), { det, guard: guardId ?? undefined })

  /** `sectionShift`: the Day / Night section the cell was clicked in; a new entry starts on it. */
  function openEdit(guard: GuardRow, detachmentId: string, date: string, sectionShift?: 'DS' | 'NS') {
    const cell = guard.days[date]
    // A no-post Day-Off shown under its home store's site is read-only: no card, editor or DAR route opens for it.
    if (cell?.readOnly) return
    // At a DAR-owned date the DAR holds the hours: route to the DAR / the conflict panel instead of
    // the hand editors (the server refuses those writes anyway — lib/dmc actions, Task 7).
    const darBlock = detachmentBlocks.find((b) => b.detachmentId === detachmentId)
    const dar = darBlock?.dar ?? null
    if (darBlock && dar?.ownedDates[date]) {
      const canAmend = !!dar.canAmendDates[date]
      const href = canAmend ? darHref(date, detachmentId, guard.guardId) : null
      if (cell?.darConflict?.open) {
        setConflictTarget({
          view: cell.darConflict, guardName: guard.guardName, detachmentName: darBlock.detachmentName,
          canResolve: canAmend && canResolveConflicts && cell.darConflict.blocked === null,
          // The server refuses a resolve on the viewer's own record (OWN_DMC_RESOLVE_REFUSED): the panel shows the reason instead of the buttons.
          ownRecord: isOwnDtrCell(viewer, guard.guardId), darHref: href,
        })
        return
      }
      // Any cell that HAS an entry opens the card (Confirm/Unconfirm stay allowed at owned dates; the
      // card shows "Edit in DAR" and hides Delete). Only an EMPTY owned cell routes straight to the DAR.
      if (cell) {
        setCardTarget({
          entryId: cell.entryId, storeId: cell.storeId, guardId: guard.guardId, detachmentId, guardName: guard.guardName, workDate: date,
          detachmentName: darBlock.detachmentName, flagType: cell.flagType, confirmed: cell.confirmed,
          manuallyEdited: cell.edited, dtrStatus: cell.status, timeIn: cell.timeIn, timeOut: cell.timeOut, hours: cell.hours, editedAt: cell.editedAt, rev: cell.rev, isExtension: cell.isExtension,
          soundoffIds: cell.soundoffIds,
          darHref: href, darOwned: true,
        })
        return
      }
      if (href) { router.push(href); return }
      toast.info('Hours at this site come from the DAR. Ask the site supervisor to change them.')
      return
    }
    if (!cell) {
      setEditTarget({
        mode: 'create',
        guardId: guard.guardId,
        guardName: guard.guardName,
        detachmentId,
        workDate: date,
        shift: sectionShift,
      })
      return
    }
    // If any underlying soundoff exists for this cell, open the SA review
    // card (Start/End tabs or single Day-off card). Otherwise fall back to
    // the legacy modal (manually-added entries with no soundoff).
    const hasSoundoff = !!(cell.soundoffIds.start || cell.soundoffIds.end || cell.soundoffIds.dayOff)
    if (hasSoundoff) {
      const block = filtered.find((b) => b.detachmentId === detachmentId)
      setCardTarget({
        entryId: cell.entryId,
        storeId: cell.storeId,
        guardId: guard.guardId,
        detachmentId,
        guardName: guard.guardName,
        workDate: date,
        detachmentName: block?.detachmentName ?? '',
        flagType: cell.flagType,
        confirmed: cell.confirmed,
        manuallyEdited: cell.edited,
        dtrStatus: cell.status,
        timeIn: cell.timeIn,
        timeOut: cell.timeOut,
        hours: cell.hours,
        editedAt: cell.editedAt,
        rev: cell.rev,
        isExtension: cell.isExtension,
        soundoffIds: cell.soundoffIds,
      })
      return
    }
    setEditTarget({
      mode: 'edit',
      entryId: cell.entryId,
      guardId: guard.guardId,
      detachmentId,
      storeId: cell.storeId,
      timeIn: cell.timeIn,
      timeOut: cell.timeOut,
      editedAt: cell.editedAt,
      rev: cell.rev,
      guardName: guard.guardName,
      workDate: date,
      currentHours: cell.hours,
      currentStatus: cell.status,
      currentShift: cell.shift === 'NS' ? 'NS' : cell.shift === 'DS' ? 'DS' : null,
      currentConfirmed: cell.confirmed,
      currentManuallyEdited: cell.edited,
    })
  }

  function runRemove() {
    const t = removeTarget
    if (!t) return
    startRemove(async () => {
      try {
        const res = await removeAddedGuard(t.id)
        // The action returned (ok or a returned error): the server answered, so a stale connection-lost toast goes (h34).
        const owed = noteServerReached()
        if (res.error) {
          setConfirmMsg(`Error: ${res.error}`)
          toast.error(res.error)
          // A definite refusal wrote nothing: no repaint. An uncertain one (the delete may have landed with only
          // the response lost) repaints once — removeAddedGuard does not revalidate, so this is the only repaint.
          if (res.uncertain) await safeRefresh({ startTransition: startRemove })
          else if (owed) await safeRefresh({ startTransition: startRemove }) // a definite refusal revalidated nothing: run the owed recovery refresh
        } else {
          toast.success(`${t.guardName} removed from this DMC`)
          // removeAddedGuard does not revalidatePath (pinned by dmc-add-guard-no-revalidate.test.ts), so this
          // refresh is the ONE success repaint. Awaited in the remove transition: `isRemoving` locks the confirm until the roster lands.
          await safeRefresh({ startTransition: startRemove })
        }
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'dmc:remove-added-guard')
        // The call itself rejected (network drop, deploy, server crash). The delete may have landed with only the
        // response lost, so repaint once so the roster shows the truth — never the raw message.
        toast.error(actionFailureText(e, 'Remove failed — check your connection and try again. It may already be removed.'))
        if (!isSignedOutRejection(e)) await safeRefresh({ startTransition: startRemove })
      } finally {
        setRemoveOpen(false)
      }
    })
  }

  function handleModalClose(refresh: boolean) {
    setEditTarget(null)
    if (refresh) void safeRefresh({ startTransition })
  }
  function handleCardClose(refresh: boolean) {
    setCardTarget(null)
    if (refresh) void safeRefresh({ startTransition })
  }
  function handleConflictClose(refresh: boolean) {
    setConflictTarget(null)
    if (refresh) void safeRefresh({ startTransition })
  }

  // The two grid rows, shared by the flat list and the Day / Night sections.
  function renderAuthRow(block: DetachmentBlock, shiftKey: 'DS' | 'NS') {
    if (supervisorView) {
      // Counted over ALL the site's guards, not the ones the search or filter kept.
      const site = detachmentBlocks.find((b) => b.detachmentId === block.detachmentId) ?? block
      return <FilledShiftRow key={`auth-${shiftKey}`} block={site} shift={shiftKey} dates={dates} />
    }
    return (
      <tr key={`auth-${shiftKey}`} className="bg-slate-50 border-b border-slate-100">
        <td className="px-3 py-1 text-[11px] italic text-slate-500 sticky left-0 z-20 bg-slate-50">
          Auth {shiftKey}
        </td>
        {dates.map((d) => {
          const a = block.authByDate[d]
          const auth = shiftKey === 'DS' ? (a?.ds ?? 0) : (a?.ns ?? 0)
          // After a closed store's last day nothing is authorized: no figure, and never "over".
          if (block.closedAfter && d > block.closedAfter) {
            return <td key={d} className="text-center py-1 text-[11px] text-slate-300" title="Store closed">·</td>
          }
          const present = block.guards.filter((g) => {
            const c = g.days[d]
            return c && c.status === 'present' && c.shift === shiftKey
          }).length
          const over = present > auth
          return (
            <td
              key={d}
              className={`text-center py-1 text-[11px] tabular-nums ${over ? 'text-red-600 font-semibold' : 'text-slate-500'}`}
              title={`${present} present / ${auth} authorized on ${shiftKey}`}
            >
              {auth}
            </td>
          )
        })}
        <td className="bg-slate-50" />
      </tr>
    )
  }

  /** `split` is set inside a shift section: its own total, and markers for the days worked in another section. */
  function renderGuardRow(block: DetachmentBlock, guard: GuardRow, split?: ShiftSectionRow & { section: ShiftSectionKey }) {
    return (
      <tr
        key={`${block.detachmentId}-${split?.section ?? ''}-${guard.guardId}`}
        className="border-t border-gray-100 hover:bg-gray-50 transition-colors"
      >
        <td className="px-3 py-2 text-gray-700 sticky left-0 z-20 bg-white">
          <span>{guard.guardName}</span>
          {guard.manuallyAdded && (
            <span
              className="ml-1.5 inline-flex items-center justify-center w-4 h-4 rounded-full bg-blue-100 text-blue-700 text-[10px] font-bold leading-none"
              title="Manually added to this DMC"
              aria-label="Manually added to this DMC"
            >+</span>
          )}
          {guard.manuallyAdded && guard.dmcAddedGuardId && rosterEditable.has(block.detachmentId) && (
            <button
              type="button"
              title="Remove from DMC"
              onClick={(e) => {
                // Synchronous, BEFORE the dialog opens — otherwise the click reaches the
                // cell/row handlers and opens the edit modal.
                e.stopPropagation()
                setRemoveTarget({ id: guard.dmcAddedGuardId!, guardName: guard.guardName })
                setRemoveOpen(true)
              }}
              className={`${TAP_MD} ml-1 text-[11px] text-red-400 hover:text-red-600 font-bold leading-none`}
            >
              ×
            </button>
          )}
        </td>
        {dates.map((d) => {
          const cell = guard.days[d]
          const onClick = () => openEdit(guard, block.detachmentId, d, split && split.section !== 'none' ? split.section : undefined)

          const other = split?.otherShift[d]
          if (other) {
            // Worked under another section: no hours and no marks here, they show once in the cell's own section.
            const { text, title } = OTHER_SHIFT[other]
            return (
              <td key={d} onClick={onClick} className={`${TAP_CELL_MD} text-center py-2 text-xs text-muted-foreground cursor-pointer hover:bg-muted`} title={title}>
                <span aria-hidden>{text}</span>
                <span className="sr-only">{title}</span>
              </td>
            )
          }

          const owned = !!block.dar?.ownedDates[d]
          if (!cell && block.closedAfter && d > block.closedAfter) {
            // The store was closed: not "no entry", not clickable, nothing to attend to.
            return (
              <td
                key={d}
                data-closed-day={d}
                className={`${TAP_CELL_MD} text-center py-2 text-slate-300 bg-slate-50`}
                title={`Store closed after ${formatDatePHT(block.closedAfter)}`}
              >
                ·
              </td>
            )
          }
          if (!cell) {
            const sug = owned ? block.dar?.suggestions[guard.guardId]?.[d] : undefined
            if (sug) {
              return (
                <td
                  key={d}
                  onClick={onClick}
                  className={`${TAP_CELL_MD} text-center py-2 font-mono italic text-slate-600 cursor-pointer hover:bg-blue-50 relative`}
                  title={sug.title}
                >
                  {sug.label}
                  <span aria-hidden className="absolute bottom-0 left-0.5 text-[8px] leading-none not-italic font-sans font-semibold text-slate-600">SO</span>
                  <span className="sr-only">{sug.title}</span>
                </td>
              )
            }
            if (guard.blankDays?.[d] === 'off') {
              return (
                <td
                  key={d}
                  onClick={onClick}
                  className={`${TAP_CELL_MD} text-center py-2 text-xs text-muted-foreground cursor-pointer hover:bg-muted`}
                  title="Not on the submitted DAR this day"
                >
                  Off
                </td>
              )
            }
            return (
              <td
                key={d}
                onClick={onClick}
                className={`${TAP_CELL_MD} text-center py-2 text-gray-300 font-mono cursor-pointer hover:bg-blue-50`}
                title={guard.blankDays?.[d] === 'elsewhere' ? 'Has a record at another site this day' : owned ? 'No DAR entry — open the DAR' : 'Click to add entry'}
              >
                x
              </td>
            )
          }
          if (cell.readOnly) {
            // A no-post Day-Off shown under the guard's home-store site: it belongs to no post here, so nothing opens or edits it.
            return (
              <td
                key={d}
                data-readonly-dayoff={d}
                className={`${TAP_CELL_MD} text-center py-2 text-blue-500 font-semibold relative`}
                title="Day-off with no post (home store), read-only"
              >
                D
              </td>
            )
          }
          if (cell.status === 'day_off') {
            return (
              <td
                key={d}
                onClick={onClick}
                className={`${TAP_CELL_MD} text-center py-2 text-blue-500 font-semibold cursor-pointer hover:bg-blue-50 relative${cell.darConflict?.open ? ' ring-2 ring-inset ring-amber-400' : ''}`}
                title={[CELL_SOURCE_BADGE[cell.source]?.title, cell.darConflict?.open && 'DAR and sound-off disagree', 'Day-off — click to edit'].filter(Boolean).join(' · ')}
              >
                D
                <CellSourceMark cell={cell} />
              </td>
            )
          }

          // Background reflects the cell's status; confirmation is
          // signaled separately by the green corner badge (see below)
          // so it survives any flag color rather than getting masked.
          let bg = ''
          let fg = 'text-gray-800'
          if (cell.flagType === 'duplicate_soundoff') { bg = 'bg-purple-50'; fg = 'text-purple-800' }
          else if (cell.flagType === 'undertime') { bg = 'bg-sky-50'; fg = 'text-sky-800' }
          else if (cell.flagType && cell.flagType !== 'extension') { bg = 'bg-red-50'; fg = 'text-red-800' }
          else if (cell.isExtension) { bg = 'bg-amber-50'; fg = 'text-amber-800' }

          // In a shift section an absent / leave day never shows its stale hours: no section total counts them.
          const hrs = cell.hours == null || (split && isNonWorkingStatus(cell.status)) ? '—' : cell.hours
          // Hover tooltip: flag label + edit attribution + confirm
          // attribution + free-text reason. Shift is intentionally
          // omitted (the cell shows a D/N superscript already).
          const editAttribution = cell.edited
            ? `edited by ${cell.editedByName ?? 'SA'}${cell.editedAt ? ` ${formatPhtDateTime(cell.editedAt, 'medium', { fallback: '' })}` : ''}`
            : null
          const confirmAttribution = cell.confirmed
            ? `confirmed by ${cell.confirmedByName ?? 'SA'}${cell.confirmedAt ? ` ${formatPhtDateTime(cell.confirmedAt, 'medium', { fallback: '' })}` : ''}`
            : null
          const tooltip = [
            cell.flagType && FLAG_LABEL[cell.flagType],
            cell.darConflict?.open && 'DAR and sound-off disagree',
            CELL_SOURCE_BADGE[cell.source]?.title,
            confirmAttribution,
            editAttribution,
            cell.editReasonDetail,
          ].filter(Boolean).join(' · ')

          // Inside a shift section the header already says which shift.
          const shiftChar = split ? null : cell.shift === 'DS' ? 'D' : cell.shift === 'NS' ? 'N' : null
          return (
            <td
              key={d}
              data-entry-date={d}
              onClick={onClick}
              className={`${TAP_CELL_MD} text-center py-2 font-mono font-medium cursor-pointer hover:brightness-95 ${bg} ${fg} relative${cell.darConflict?.open ? ' ring-2 ring-inset ring-amber-400' : ''}`}
              title={tooltip || 'Click to edit'}
            >
              <span>{hrs}</span>
              {shiftChar && (
                <sup className="ml-0.5 text-[9px] text-slate-500 font-semibold">{shiftChar}</sup>
              )}
              {cell.edited && (
                <span className="absolute top-0 right-0.5 text-[9px] text-purple-600" aria-hidden>✎</span>
              )}
              {cell.flagType && cell.flagType !== 'extension' && (
                <span className="absolute top-0 left-0.5 text-[9px]" aria-hidden>⚠</span>
              )}
              {/* Confirmed indicator: small filled circle that survives any
                  flag background. Distinct from the per-day "✓" Confirm
                  button glyph (action) so legend and buttons don't clash. */}
              {cell.confirmed && (
                <span
                  className="absolute bottom-0 right-0.5 inline-block w-1.5 h-1.5 rounded-full bg-green-500 ring-1 ring-white"
                  aria-hidden
                />
              )}
              <CellSourceMark cell={cell} />
            </td>
          )
        })}
        <td className="px-3 py-2 text-right font-semibold tabular-nums text-gray-900">
          {total(split ? split.totalHours : guard.totalHours)}
        </td>
      </tr>
    )
  }

  function renderShiftSections(block: DetachmentBlock) {
    // `block` holds only the guards the search / status chip kept; these are the site's sections before that.
    const unfiltered = splitGuardsByShift(detachmentBlocks.find((b) => b.detachmentId === block.detachmentId)?.guards ?? [], dates)
    return splitGuardsByShift(block.guards, dates).map((section, i) => {
      const { key, rows } = section
      // No authorization after a closed store's last day, same as the Auth row's cells.
      const authorized = key !== 'none' && dates.some((d) =>
        !(block.closedAfter && d > block.closedAfter) && (block.authByDate[d]?.[key === 'DS' ? 'ds' : 'ns'] ?? 0) > 0)
      // An empty section shows only for an authorized shift that nobody works, not one the filter emptied.
      if (rows.length === 0 && (!authorized || unfiltered[i].rows.length > 0)) return null
      return (
        <Fragment key={key}>
          <tr className="border-t border-border bg-muted">
            <td className="px-3 py-1.5 font-semibold text-foreground sticky left-0 z-20 bg-muted">
              {`${SECTION_LABEL[key]} · ${rows.length} guard${rows.length === 1 ? '' : 's'}`}
            </td>
            <td colSpan={dates.length + 1} />
          </tr>
          {key !== 'none' && renderAuthRow(block, key)}
          {rows.map((row) => renderGuardRow(block, row.guard, { ...row, section: key }))}
          {rows.length > 0 && (key !== 'none' || section.totalHours > 0) && (
            <tr className="border-t border-border">
              <td className="px-3 py-1.5 font-semibold text-foreground sticky left-0 z-20 bg-card">
                {key === 'none' ? 'No shift total' : `${key} total`}
              </td>
              {dates.map((d) => (
                // Not font-mono like the cells above: a big site's total ("240.18") would run into the next day's column.
                <td key={d} className="text-center py-1.5 font-semibold tabular-nums tracking-tight text-foreground">
                  {total(section.dailyHours[d])}
                </td>
              ))}
              <td className="px-3 py-1.5 text-right font-semibold tabular-nums text-foreground">{total(section.totalHours)}</td>
            </tr>
          )}
        </Fragment>
      )
    })
  }

  const periodSelect = (
    <select
      onChange={handlePeriodSelect}
      value={selectedPeriodId}
      className={`${TAP_SELECT_MD} text-base md:text-sm rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-400 min-w-[180px]`}
      style={{ backgroundColor: '#334155', color: '#f8fafc', border: '1px solid #64748b' }}
    >
      {!selectedPeriodId && <option value="">Custom: {fmtPeriod(periodStart, periodEnd)}</option>}
      {payrollPeriods.map((p) => (
        <option key={p.id} value={p.id}>{fmtPeriod(p.start, p.end)}</option>
      ))}
    </select>
  )
  const dateControls = (
    <div className="flex flex-wrap items-center gap-1.5 max-w-full">
      <input
        type="date"
        value={customFrom}
        onChange={(e) => {
          // Honor the user's chosen Start date as-is. Auto-fill End
          // with a 15-day inclusive period so they have a valid
          // default — they can bump End by 1 day for a 16-day
          // period (e.g., months ending on the 31st). The min/max
          // on the End input enforces the 15-or-16-day rule.
          const v = e.target.value
          setCustomFrom(v)
          if (v && /^\d{4}-\d{2}-\d{2}$/.test(v)) {
            setCustomTo(addDays(v, 14))
          }
        }}
        disabled={isPending}
        className={`${TAP_MD} text-sm rounded-lg px-2 py-2 disabled:opacity-60`}
        style={{ backgroundColor: '#334155', color: '#f8fafc', border: '1px solid #64748b' }}
      />
      <span className="text-slate-300 text-xs">to</span>
      <input
        type="date"
        value={customTo}
        onChange={(e) => setCustomTo(e.target.value)}
        min={customFrom && /^\d{4}-\d{2}-\d{2}$/.test(customFrom) ? addDays(customFrom, 14) : undefined}
        max={customFrom && /^\d{4}-\d{2}-\d{2}$/.test(customFrom) ? addDays(customFrom, 15) : undefined}
        disabled={isPending}
        className={`${TAP_MD} text-base md:text-sm rounded-lg px-2 py-2 disabled:opacity-60`}
        style={{ backgroundColor: '#334155', color: '#f8fafc', border: '1px solid #64748b' }}
      />
      <button
        type="button"
        onClick={applyCustomRange}
        disabled={!!customError || (customFrom === periodStart && customTo === periodEnd) || isPending}
        className={`${TAP_MD} text-sm rounded-lg px-3 py-2 font-medium text-white disabled:opacity-50 disabled:cursor-not-allowed inline-flex items-center gap-1.5`}
        style={{ backgroundColor: '#2563eb' }}
      >
        {isPending ? (
          <>
            <span className="inline-block h-3 w-3 rounded-full border-2 border-white border-t-transparent animate-spin" />
            Applying…
          </>
        ) : 'Apply'}
      </button>
    </div>
  )

  return (
    <div className="min-h-dvh bg-gray-50">
      {realtimeDetachmentIds && realtimeDetachmentIds.length > 0 && (
        <DmcNewSoundoffsBanner
          detachmentIds={realtimeDetachmentIds}
          homeStoreIds={realtimeHomeStoreIds}
          channelKey={revalidatePath}
        />
      )}
      {editTarget && (
        <EditCellModal
          target={editTarget}
          revalidatePath={revalidatePath}
          onClose={handleModalClose}
          ownRecord={isOwnDtrCell(viewer, editTarget.guardId)}
          complianceSurface={dtrCompliance ? soundoffSurface : undefined}
        />
      )}
      {cardTarget && (
        <SoundoffCellCard
          target={{ ...cardTarget, surface: soundoffSurface }}
          revalidatePath={revalidatePath}
          onClose={handleCardClose}
          viewer={viewer}
          showCompliance={dtrCompliance}
        />
      )}

      {conflictTarget && (
        <DarConflictPanel target={conflictTarget} onClose={handleConflictClose} />
      )}

      <ConfirmActionDialog
        open={removeOpen}
        onOpenChange={setRemoveOpen}
        title={`Remove ${removeTarget?.guardName ?? ''} from this DMC?`}
        description="Any hours already saved will stay."
        confirmLabel="Remove"
        pendingLabel="Removing…"
        pending={isRemoving}
        onConfirm={runRemove}
      />

      {addGuardFor && (
        <AddGuardToDmcModal
          detachmentId={addGuardFor.detachmentId}
          detachmentName={addGuardFor.detachmentName}
          periodStart={periodStart}
          periodEnd={periodEnd}
          clientGuardPool={addGuardFor.clientGuardPool}
          existingGuardIds={addGuardFor.existingGuardIds}
          onClose={() => setAddGuardFor(null)}
          // Called after a save AND from the modal's rejection path (the write may have landed): probe first, never a bare refresh (h34).
          onChanged={() => void safeRefresh()}
          onNotice={setConfirmMsg}
        />
      )}

      {/* Header */}
      {supervisorView ? <SupervisorDmcHeader periodSelect={periodSelect} dateControls={dateControls} error={customError} /> : (
      <div style={{ backgroundColor: '#0F172A' }} className="px-6 py-4">
        <div className="max-w-full mx-auto flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <div>
            <h1 className="text-lg font-bold text-white tracking-wide uppercase">DMC (Detachment Manhour Chart)</h1>
            <p className="text-base font-semibold text-slate-200 mt-1">{fmtPeriod(periodStart, periodEnd)}</p>
          </div>
          <div className="flex min-w-0 max-w-full items-center gap-2 flex-wrap">
            {showSaFilter && saOptions.length > 0 && (
              <select
                onChange={(e) => navigate({ sa: e.target.value || null })}
                value={currentSaFilter ?? ''}
                className={`${TAP_SELECT_MD} text-base md:text-sm rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-400 min-w-[160px]`}
                style={{ backgroundColor: '#334155', color: '#f8fafc', border: '1px solid #64748b' }}
              >
                <option value="">All SAs</option>
                {saOptions.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            )}
            {periodSelect}
            {dateControls}
          </div>
        </div>
        <p className="mt-1.5 text-[11px] text-slate-400">
          Pick any Start date — End auto-fills to a 15-day period and is locked to either 15 or 16 days inclusive.
        </p>
        {customError && (
          <p className="mt-2 text-xs text-red-200 bg-red-900/40 border border-red-500/30 rounded-md px-3 py-1 inline-block">
            {customError}
          </p>
        )}
      </div>
      )}

      <div className="max-w-full mx-auto px-6 py-6 space-y-5">
        {/* Summary bar */}
        {supervisorView ? (
          // One click applies a tile's filter, a second click clears it; the pressed state moves before the page reloads.
          <SupervisorDmcTiles stats={stats} active={pendingStatus} onSelect={(id) => { setPendingStatus(id); navigate({ status: id || null }) }} />
        ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
          {[
            { label: 'Total Guards',     value: stats.totalGuards,         color: 'bg-blue-50 border-blue-200 text-blue-900' },
            { label: 'Confirmed',        value: stats.totalConfirmed,      color: stats.totalConfirmed > 0 ? 'bg-green-50 border-green-200 text-green-900' : 'bg-gray-50 border-gray-200 text-gray-800' },
            { label: 'Unconfirmed',      value: stats.unconfirmedCount,    color: stats.unconfirmedCount > 0 ? 'bg-red-50 border-red-200 text-red-900' : 'bg-gray-50 border-gray-200 text-gray-800' },
            { label: 'Needs Attention',  value: stats.needsAttentionCount, color: stats.needsAttentionCount > 0 ? 'bg-orange-50 border-orange-200 text-orange-900' : 'bg-gray-50 border-gray-200 text-gray-800' },
            { label: 'Extensions',       value: stats.totalExtensions,     color: stats.totalExtensions > 0 ? 'bg-amber-50 border-amber-200 text-amber-900' : 'bg-gray-50 border-gray-200 text-gray-800' },
            { label: 'Edited',           value: stats.editedCount,         color: stats.editedCount > 0 ? 'bg-purple-50 border-purple-200 text-purple-900' : 'bg-gray-50 border-gray-200 text-gray-800' },
          ].map((c) => (
            <div key={c.label} className={`rounded-xl border px-4 py-3 ${c.color}`}>
              <p className="text-2xl font-bold tabular-nums">{c.value}</p>
              <p className="text-xs font-medium mt-0.5 opacity-75">{c.label}</p>
            </div>
          ))}
        </div>
        )}

        {/* Needs-attention queue */}
        {attentionQueue.length > 0 && (
          <div className="rounded-xl border border-orange-200 bg-orange-50 px-4 py-3">
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-sm font-semibold text-orange-900">
                {attentionQueue.length} entr{attentionQueue.length === 1 ? 'y' : 'ies'} need SA attention
              </h3>
            </div>
            <div className="max-h-48 overflow-y-auto divide-y divide-orange-200">
              {attentionQueue.slice(0, 50).map((item, i) => (
                <button
                  key={i}
                  onClick={() => openEdit(item.guard, item.block.detachmentId, item.date)}
                  className={`${TAP_MD} w-full flex items-center justify-between py-1.5 px-2 text-left text-xs hover:bg-orange-100 rounded`}
                >
                  <span className="flex items-center gap-2">
                    <span className="text-orange-600">⚠</span>
                    <span className="font-medium text-gray-800">{item.block.detachmentName}</span>
                    <GroupChip label={item.block.groupLabel ?? null} />
                    <span className="text-gray-600">·</span>
                    <span className="text-gray-700">{item.guard.guardName}</span>
                    <span className="text-gray-500">· {item.date}</span>
                  </span>
                  <span className="text-orange-800 font-medium">
                    {item.cell?.darConflict?.open ? 'DAR ≠ sound-off' : (FLAG_LABEL[item.cell?.flagType ?? ''] ?? item.cell?.flagType)}
                  </span>
                </button>
              ))}
              {attentionQueue.length > 50 && (
                <p className="text-xs text-gray-500 pt-2">…and {attentionQueue.length - 50} more.</p>
              )}
            </div>
          </div>
        )}

        {/* Toolbar: search + status chips + actions */}
        <div className="flex flex-col gap-3">
          {!supervisorView && (
          <div className="flex flex-wrap items-center gap-1.5">
            {STATUS_CHIPS.map((chip) => {
              const active = pendingStatus === chip.id
              return (
                <button
                  key={chip.id}
                  onClick={() => setPendingStatus(chip.id)}
                  className={`${TAP_MD} text-xs px-3 py-1.5 rounded-full border transition-colors ${
                    active
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white text-gray-700 border-gray-300 hover:border-gray-400'
                  }`}
                >
                  {chip.label}
                </button>
              )
            })}
            <button
              type="button"
              onClick={() => navigate({ status: pendingStatus || null })}
              disabled={pendingStatus === currentStatusFilter}
              className={`${TAP_MD} text-xs px-3 py-1.5 rounded-full font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed`}
            >
              Apply
            </button>
          </div>
          )}

          <div className="flex flex-col sm:flex-row gap-2 items-start sm:items-center justify-between">
            <input
              type="text"
              placeholder="Search branch or guard..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onBlur={onSearchBlur}
              onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
              className={`${TAP_MD} w-full sm:w-64 border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500`}
            />
            <div className="flex gap-2 items-center shrink-0 flex-wrap">
              {confirmMsg && (
                <span role="status" aria-live="polite" className="text-xs text-gray-600 bg-gray-100 px-3 py-1.5 rounded-lg">{confirmMsg}</span>
              )}
              {saGrouped && (
                <button
                  onClick={toggleAllSas}
                  className={`${TAP_MD} text-sm border border-gray-300 rounded-lg px-3 py-1.5 bg-white hover:bg-gray-50 text-gray-700 transition-colors`}
                >
                  {allExpanded ? 'Collapse all' : 'Expand all'}
                </button>
              )}
              {supervisorView && <SupervisorDmcLegend hasDar={detachmentBlocks.some((b) => b.dar)} />}
              <button
                onClick={() => exportCsv(detachmentBlocks, dates, splitByShift)}
                className={`${TAP_MD} text-sm border border-gray-300 rounded-lg px-3 py-1.5 bg-white hover:bg-gray-50 text-gray-700 transition-colors`}
              >
                Export CSV
              </button>
              {rawExportUrl && (
                <a
                  href={dtrRawExportHref(rawExportUrl, { periodStart, periodEnd, sa: currentSaFilter, status: currentStatusFilter, q: debouncedSearch })}
                  className={`${TAP_MD} block text-sm border border-gray-300 rounded-lg px-3 py-1.5 bg-white hover:bg-gray-50 text-gray-700 transition-colors`}
                >
                  Export raw entries (CSV)
                </a>
              )}
              {dmcPrintUrl && (
                <a
                  href={`${dmcPrintUrl}?periodStart=${periodStart}&periodEnd=${periodEnd}${currentSaFilter ? `&sa=${currentSaFilter}` : ''}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={`${TAP_MD} block text-sm border border-gray-300 rounded-lg px-3 py-1.5 bg-white hover:bg-gray-50 text-gray-700 transition-colors`}
                >
                  DMC Print
                </a>
              )}
              {periodLocked && (
                <span
                  className={`inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium ${isAdmin ? 'bg-amber-100 text-amber-800 border border-amber-200' : 'bg-slate-200 text-slate-600 border border-slate-300'}`}
                  title={isAdmin
                    ? 'Period is closed. You can still edit as admin — changes affect a billed period.'
                    : 'Period is closed. Ask an admin to reopen it before editing.'}
                >
                  <span aria-hidden>🔒</span>
                  Period closed{isAdmin ? ' (admin override)' : ''}
                </span>
              )}
              {visibleScope.unconfirmed > 0 && (
                <span
                  className="text-xs text-gray-600 bg-gray-100 px-3 py-1.5 rounded-lg"
                  title={supervisorView ? 'Use "Confirm clean" on a site or a day, or open a cell and click Confirm.' : 'Confirmation is per cell — open each cell and click Confirm.'}
                >
                  {visibleScope.unconfirmed} unconfirmed{supervisorView ? '' : ' (per-cell only)'}
                </span>
              )}
            </div>
          </div>
        </div>

        {darNotice && (
          <p role="status" className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
            {darNotice}
          </p>
        )}

        {/* Legend — describes indicators used on branch/guard rows below */}
        {!supervisorView && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-gray-600 bg-white border border-gray-200 rounded-lg px-4 py-2.5">
          <span className="text-xs font-semibold text-gray-700 uppercase tracking-wide mr-1">
            Legend:
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block w-4 h-4 bg-amber-50 border border-amber-200 rounded" />
            Over authorized hours
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block w-4 h-4 bg-sky-50 border border-sky-200 rounded" />
            Under authorized hours
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block w-4 h-4 bg-red-50 border border-red-200 rounded" />
            Needs attention
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block w-4 h-4 bg-purple-50 border border-purple-200 rounded" />
            Duplicate
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block w-1.5 h-1.5 rounded-full bg-green-500 ring-1 ring-white" />
            Confirmed
          </span>
          <span className="flex items-center gap-1.5">
            <span className="text-purple-700 font-semibold">✎</span>
            Edited
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-flex items-center justify-center w-4 h-4 rounded-full bg-blue-100 text-blue-700 text-[10px] font-bold leading-none">+</span>
            Manually added
          </span>
          <span className="flex items-center gap-1.5">
            <span className="font-semibold text-blue-500">D</span>
            Day-off
          </span>
          <span className="flex items-center gap-1.5">
            <span className="font-mono text-gray-400">x</span>
            No record
          </span>
          <span className="flex items-center gap-1.5">
            <span className="font-sans text-[10px] font-semibold text-slate-600">DAR / SO / M</span>
            — where the hours came from
          </span>
          {splitByShift && (
            <span className="flex items-center gap-1.5">
              <span className="font-semibold text-muted-foreground">DS / NS</span>
              — worked the other shift that day
            </span>
          )}
          {detachmentBlocks.some((b) => b.dar) && (
            <>
              <span className="flex items-center gap-1.5">
                <span className="inline-block w-4 h-4 rounded ring-2 ring-inset ring-amber-400 bg-white" />
                ≠ amber ring — DAR and sound-off disagree
              </span>
              <span className="flex items-center gap-1.5">
                <span className="font-mono italic text-slate-500">≈8.0</span>
                faded — sounded off, no DAR entry yet
              </span>
            </>
          )}
        </div>
        )}

        {/* Pivot table */}
        <div className="rounded-xl border border-gray-200 bg-white overflow-hidden">
          <ScrollHintRow>
            <table className="text-xs border-collapse w-full" style={{ minWidth: `${Math.max(600, 200 + dates.length * 46)}px` }}>
              <thead>
                <tr style={{ backgroundColor: '#0F172A' }} className="text-white">
                  <th className="text-left px-3 py-2.5 font-semibold tracking-wide whitespace-nowrap sticky left-0 z-10" style={{ backgroundColor: '#0F172A', minWidth: '200px' }}>
                    <div className="text-[11px] font-normal text-slate-300">{fmtPeriod(periodStart, periodEnd)}</div>
                    <div>Branch / Guard</div>
                  </th>
                  {dates.map((d) => {
                    const { day, dow } = fmtDateHeader(d)
                    return (
                      <th key={d} className="text-center px-1 py-2 font-semibold" style={{ minWidth: '44px' }}>
                        <div>{day}</div>
                        <div className="text-slate-400 font-normal">{dow}</div>
                      </th>
                    )
                  })}
                  <th className="text-right px-3 py-2.5 font-semibold tracking-wide whitespace-nowrap" style={{ minWidth: '64px' }}>Total</th>
                </tr>
              </thead>
              {/* A 44px floor was available and TAKEN on the per-date cells below (TAP_CELL_MD):
                  each date column is already sized to 46px (see the table's minWidth above), so a
                  44px cell tiles inside its own column instead of overlapping its neighbours — the
                  table's scrollWidth is unchanged and the whole constant reverts at md. The cost is
                  vertical row height only, on a grid that already scrolls horizontally. */}
              <tbody>
                {filtered.length === 0 && (
                  <tr>
                    <td colSpan={dates.length + 2} className="px-4 py-8 text-center text-sm text-gray-400">
                      No records found.
                    </td>
                  </tr>
                )}

                {filtered.map((block, idx) => {
                  const saKey = block.primarySa
                  const showSaHeader =
                    saKey !== null && (idx === 0 || filtered[idx - 1].primarySa !== saKey)
                  const isExpanded = saKey === null || effectiveExpandedSAs.has(saKey)
                  return (
                  <Fragment key={block.detachmentId}>
                    {showSaHeader && saKey !== null && (
                      <tr className="border-t-4 border-slate-400">
                        <td
                          colSpan={dates.length + 2}
                          className={`${TAP_CELL_MD} sticky left-0 z-20 bg-slate-700 text-white px-4 py-2 text-xs font-bold cursor-pointer hover:bg-slate-600`}
                          onClick={() => toggleSa(saKey)}
                        >
                          <div className="flex items-center gap-3 flex-wrap">
                            <span className="uppercase tracking-wide">{effectiveExpandedSAs.has(saKey) ? '▼' : '▶'} SA: {saKey}</span>
                            {(() => {
                              const s = saStats.get(saKey)
                              if (!s) return null
                              return (
                                <span className="text-[11px] font-normal text-slate-300 flex gap-3">
                                  <span>{s.branches} branch{s.branches === 1 ? '' : 'es'}</span>
                                  <span>· {s.guards} guard{s.guards === 1 ? '' : 's'}</span>
                                  {s.unconfirmed > 0 && <span className="text-red-300">· {s.unconfirmed} unconfirmed</span>}
                                  {s.flagged > 0 && <span className="text-orange-300">· {s.flagged} flagged</span>}
                                  {s.extensions > 0 && <span className="text-amber-300">· {s.extensions} ext.</span>}
                                </span>
                              )
                            })()}
                          </div>
                        </td>
                      </tr>
                    )}
                    {isExpanded && (<>

                    {(() => {
                      // Branch-level rollup for the chip on the row label.
                      // Per-day confirm buttons live in the date cells below
                      // and compute their own (smaller) counts.
                      let branchTotal = 0
                      let branchConfirmed = 0
                      for (const g of block.guards) {
                        for (const d of dates) {
                          const c = g.days[d]
                          if (!c || c.readOnly) continue
                          branchTotal++
                          if (c.confirmed) branchConfirmed++
                        }
                      }
                      const allConfirmed = branchTotal > 0 && branchConfirmed === branchTotal
                      const siteClean = cleanBySite.get(block.detachmentId)
                      const chipClass = branchTotal === 0
                        ? 'bg-slate-200 text-slate-500'
                        : allConfirmed
                          ? 'bg-green-100 text-green-700 border border-green-200'
                          : 'bg-amber-100 text-amber-800 border border-amber-200'
                      return (
                        <>
                        <tr className="bg-slate-100 border-t-2 border-slate-300">
                          <td className="px-3 py-2 font-semibold text-slate-800 sticky left-0 z-20 bg-slate-100">
                            <span>{block.detachmentName}</span>
                            <GroupChip label={block.groupLabel ?? null} />
                            {formatShiftTimes(block.shiftTimes) && (
                              <span data-testid="store-shift-times" className="block text-xs font-normal leading-tight text-muted-foreground sm:ml-2 sm:inline">
                                {formatShiftTimes(block.shiftTimes)}
                              </span>
                            )}
                            {block.dar && (
                              <span
                                className="ml-2 inline-flex items-center rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700"
                                title={block.dar.ownsFrom ? `Hours come from the DAR from ${formatDatePHT(block.dar.ownsFrom)}` : 'Hours came from the DAR on some days shown'}
                              >
                                DAR
                              </span>
                            )}
                            {block.dar?.openDate && (
                              <a
                                href={darHref(block.dar.openDate, block.detachmentId, null)}
                                className={`${TAP_MD} inline-flex items-center md:inline ml-2 text-xs font-normal text-blue-600 hover:text-blue-800 hover:underline`}
                              >
                                Open DAR
                              </a>
                            )}
                            {branchTotal > 0 && (
                              <span
                                className={`ml-2 inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium ${chipClass}`}
                                title={allConfirmed ? 'All entries confirmed' : `${branchTotal - branchConfirmed} entr${branchTotal - branchConfirmed === 1 ? 'y' : 'ies'} pending`}
                              >
                                {allConfirmed && <span className="inline-block w-1.5 h-1.5 rounded-full bg-green-500" />}
                                {branchConfirmed}/{branchTotal} confirmed
                              </span>
                            )}
                            {supervisorView && (
                              // The site's own status and controls, on their own wrapping line.
                              <span className="mt-1 flex flex-wrap items-center gap-2 font-normal empty:hidden">
                                <DmcSiteChip status={block.dmcStatus} />
                                {siteClean && siteClean.clean.length > 0 && (
                                  <ConfirmCleanSiteButton
                                    count={siteClean.clean.length}
                                    onClick={() => setCleanRequest({ open: true, site: block.detachmentName, when: fmtPeriod(periodStart, periodEnd), entries: siteClean.clean, others: siteClean.otherDates.length })}
                                  />
                                )}
                                {block.draftPrintable && (
                                  <DraftDmcButton key={`${periodStart}|${periodEnd}`} detachmentId={block.detachmentId} periodStart={periodStart} periodEnd={periodEnd} />
                                )}
                              </span>
                            )}
                            {dmcPrintUrl && (
                              <a
                                href={`${dmcPrintUrl}?periodStart=${periodStart}&periodEnd=${periodEnd}&detachment=${block.detachmentId}`}
                                target="_blank"
                                rel="noopener noreferrer"
                                className={`${TAP_MD} inline-flex items-center md:inline ml-2 text-[11px] font-normal text-blue-600 hover:text-blue-800 hover:underline`}
                                onClick={(e) => e.stopPropagation()}
                              >
                                Print DMC
                              </a>
                            )}
                          </td>
                          {dates.map((d) => {
                            const clean = siteClean?.clean.filter((e) => e.date === d) ?? []
                            return (
                              <td key={d} className="bg-slate-100">
                                {clean.length > 0 && (
                                  <span className="flex justify-center">
                                    <ConfirmCleanDayButton
                                      date={d}
                                      count={clean.length}
                                      onClick={() => setCleanRequest({ open: true, site: block.detachmentName, when: formatShortDatePHT(d), entries: clean, others: siteClean!.otherDates.filter((x) => x === d).length })}
                                    />
                                  </span>
                                )}
                              </td>
                            )
                          })}
                          <td className="px-3 py-2 text-right font-semibold text-slate-800 tabular-nums">
                            {total(Math.round(block.totalHours * 100) / 100)}
                          </td>
                        </tr>
                        {block.dar && block.dar.missing.length > 0 && (
                          <DarWarningRow colSpan={dates.length + 2}>
                            {block.dar.missing.length} guard{block.dar.missing.length === 1 ? '' : 's'} sounded off with no DAR entry:
                            <DarWarningItems
                              items={block.dar.missing.flatMap((m) => m.dates.map((x) => ({
                                key: `${m.guardId}|${x.date}`,
                                text: `${m.guardName} · ${formatShortDatePHT(x.date)}${x.draft ? ' (draft not submitted)' : ''}`,
                                href: block.dar!.canAmendDates[x.date] ? darHref(x.date, block.detachmentId, m.guardId) : null,
                              })))}
                            />
                          </DarWarningRow>
                        )}
                        {block.dar && block.dar.duplicates.length > 0 && (
                          <DarWarningRow colSpan={dates.length + 2}>
                            {duplicateGuardsLabel(block.dar.duplicates)}
                            <DarWarningItems
                              items={block.dar.duplicates.map((x) => ({
                                key: `${x.guardId}|${x.date}`,
                                text: `${x.guardName} · ${formatShortDatePHT(x.date)}`,
                                href: block.dar!.canAmendDates[x.date] ? darHref(x.date, block.detachmentId, x.guardId) : null,
                              }))}
                            />
                          </DarWarningRow>
                        )}
                        </>
                      )
                    })()}

                    {splitByShift ? renderShiftSections(block) : (<>
                    {/* Authorized guards rows — DS and NS */}
                    {(['DS', 'NS'] as const).map((shiftKey) => renderAuthRow(block, shiftKey))}

                    {block.guards.map((guard) => renderGuardRow(block, guard))}
                    </>)}

                    {block.clientGuardPool && block.clientGuardPool.length > 0 && (!block.dar || dates.some((d) => !block.dar!.ownedDates[d])) && rosterEditable.has(block.detachmentId) && (
                      <tr className="border-t border-dashed border-gray-200">
                        <td colSpan={dates.length + 2} className="px-3 py-1.5 sticky left-0 z-20 bg-white">
                          <button
                            type="button"
                            onClick={() => {
                              // A fresh add must not inherit the last "already on this DMC" line.
                              setConfirmMsg(null)
                              setAddGuardFor({
                                detachmentId: block.detachmentId,
                                detachmentName: block.detachmentName,
                                clientGuardPool: block.clientGuardPool ?? [],
                                // A guard listed only from the roster has nothing saved on this DMC: still offered.
                                existingGuardIds: block.guards.filter((g) => !g.rosterOnly).map((g) => g.guardId),
                              })
                            }}
                            className={`${TAP_MD} text-xs text-blue-600 hover:text-blue-800 hover:underline font-medium`}
                          >
                            + Add Guard
                          </button>
                        </td>
                      </tr>
                    )}
                    </>)}
                  </Fragment>
                  )
                })}

                {filtered.length > 0 && (
                  <tr className="border-t-2 border-slate-300 bg-slate-50">
                    <td className="px-3 py-2.5 font-bold text-slate-800 sticky left-0 z-20 bg-slate-50">Grand Total</td>
                    {dates.map((d) => (supervisorView
                      ? <td key={d} className="text-center py-2.5 font-bold tabular-nums tracking-tight text-foreground">{formatTotal(dayTotals[d])}</td>
                      : <td key={d} className="bg-slate-50" />
                    ))}
                    <td className="px-3 py-2.5 text-right font-bold text-slate-800 tabular-nums">
                      {total(Math.round(grandTotal * 100) / 100)}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </ScrollHintRow>
        </div>

      </div>
      {supervisorView && (
        <ConfirmCleanDialog request={cleanRequest} path={revalidatePath} onClose={() => setCleanRequest((r) => r && { ...r, open: false })} />
      )}
    </div>
  )
}
