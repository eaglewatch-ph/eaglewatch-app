'use client'

import { useShortcutSection } from '@/components/shortcuts/ShortcutsContext'
import { usePlatformModKey } from '@/lib/ui/platform'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, useTransition } from 'react'
import Link from 'next/link'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { useUrlParams } from '@/lib/use-url-params'
import {
  GAP_THRESHOLD_PTS,
  cellGapPts,
  findNextBlankScore,
  isFullyEncoded,
  isPassingScore,
  matchesFilter,
  matchesSearch,
  scorePct,
  computeStats,
  employmentChipLabel,
  groupBySupervisor,
  validateScoreInput,
} from '@/lib/client-exams/summary-pure'
import { quarterLabel, quarterShortLabel } from '@/lib/client-exams/periods'
import type { BlankScoreTarget } from '@/lib/client-exams/summary-pure'
import type {
  AppExamCell,
  ClientExamDef,
  ExamGuardRow,
  ExamRowFilter,
  ExamStoreRef,
  ExamSummaryPayload,
  ExamSupervisorGroup,
} from '@/lib/client-exams/types'
import { saveClientExamCell, setClientExamPeriodOpen } from './actions'
import { TAP_LG, TAP_SELECT_LG } from '@/lib/ui/tap-target'
import PrintOnlyHeader from '@/components/print/PrintOnlyHeader'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

const GROUPS_PER_PAGE_OPTIONS = [2, 4, 7, 999] as const

/**
 * Finger-sized below `lg`, compact from `lg` up.
 *
 * `lg` is the same breakpoint the card view uses, deliberately: above it the
 * user has a pointer and a spreadsheet, below it a thumb and a card list. One
 * switch, not two — a control that shrinks at a different width than the layout
 * it sits in is how you end up with 26px page buttons under a card view.
 *
 * This started as a local constant here and is now the shared `TAP_LG` — the
 * portal sweep generalised `lib/ui/tap-target.ts` into one constant per
 * breakpoint, of which this page's `lg` is one. The alias keeps every call
 * site below reading the same as before; the only behaviour change is that
 * `TAP_LG` also carries `touch-manipulation` (drops the 300ms
 * double-tap-to-zoom delay), which the hand-rolled version was missing.
 */
const TAP = TAP_LG

/**
 * The three frozen columns. Their `left` offsets only line up if the columns
 * are exactly these widths, so the width is pinned here (min = max = width) and
 * the same object drives both the `<th>` and the `<td>` — a hardcoded offset in
 * one place and an auto-sized column in the other silently overlaps once the
 * grid is actually scrolled sideways.
 */
const STICKY = {
  store: { left: 0, width: 180 },
  status: { left: 180, width: 104 },
  name: { left: 284, width: 200 },
} as const

function stickyStyle(col: keyof typeof STICKY) {
  const { left, width } = STICKY[col]
  return { left, width, minWidth: width, maxWidth: width }
}

type CellState = 'idle' | 'saving' | 'saved' | 'error'

/** Filter labels — shared by the on-screen selects and the print header. */
const STATUS_FILTER_LABEL = {
  all: 'All statuses',
  regular: 'Regular',
  reliever: 'Fixed Reliever',
} as const
const ROW_FILTER_LABEL: Record<ExamRowFilter, string> = {
  all: 'All rows',
  missing_gadc: 'Missing GADC score',
  not_taken_app: 'Not taken in app',
  gap: `Score gap ≥ ${GAP_THRESHOLD_PTS} pts`,
  failed_either: 'Failed either exam',
  no_account: 'No app account',
}

/** PHT-pinned short date for an ISO instant (invariant #5 / lint:tz). */
function fmtDay(iso: string): string {
  return new Date(iso).toLocaleDateString('en-PH', {
    timeZone: 'Asia/Manila',
    month: 'short',
    day: 'numeric',
  })
}

export default function ExamSummaryClient({ payload }: { payload: ExamSummaryPayload }) {
  const { writeParams } = useUrlParams()
  const safeRefresh = useSafeRefresh()
  const [, startTransition] = useTransition()

  const scoreDefs = useMemo(() => payload.defs.filter((d) => d.kind === 'score'), [payload.defs])
  const textDefs = useMemo(() => payload.defs.filter((d) => d.kind === 'text'), [payload.defs])

  // Local overlay of saved edits so the grid updates without a full refetch.
  const [edits, setEdits] = useState<Record<string, { score: number | null; note: string | null; encodedAt: string }>>({})
  const [cellStates, setCellStates] = useState<Record<string, CellState>>({})
  const [cellErrors, setCellErrors] = useState<Record<string, string>>({})
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(null)
  const gridRef = useRef<HTMLDivElement>(null)

  // ── the two URL-backed filters ──────────────────────────────
  // Both the SA filter and the row filter live in the URL, so a reload, a
  // quarter switch or a pasted link ("this SA's guards who still need a GADC
  // score") all come back to the same view, and the CSV export inherits it.
  //
  // Each is rendered from an optimistic overlay rather than straight off the
  // payload. `writeParams` uses `router.replace`, so the server value only
  // moves when the RSC payload commits — measured at ~3s on this page in dev.
  // Reading the prop directly would leave the `<select>` showing its old
  // option and the chips highlighting the old SA for that whole window, which
  // reads as a dead control. The filtering itself is pure client-side work
  // over `payload.groups`, so applying the pick immediately is also the
  // truthful thing to show.
  //
  // Reconciliation is the same "server wins" idiom as `openKeys` below: when
  // the payload's value moves, that navigation has landed and the overlay is
  // dropped — including when the loader *rejected* the value (a stale `?sa=`
  // for a supervisor no longer on the page comes back as `all`).
  const [pendingSaFilter, setPendingSaFilter] = useState<string | null>(null)
  const [syncedSaFilter, setSyncedSaFilter] = useState(payload.saFilter)
  if (syncedSaFilter !== payload.saFilter) {
    setSyncedSaFilter(payload.saFilter)
    setPendingSaFilter(null)
  }
  const supervisorFilter = pendingSaFilter ?? payload.saFilter

  const [pendingRowFilter, setPendingRowFilter] = useState<ExamRowFilter | null>(null)
  const [syncedRowFilter, setSyncedRowFilter] = useState(payload.rowFilter)
  if (syncedRowFilter !== payload.rowFilter) {
    setSyncedRowFilter(payload.rowFilter)
    setPendingRowFilter(null)
  }
  const rowFilter = pendingRowFilter ?? payload.rowFilter

  const setSupervisorFilter = useCallback(
    (value: string) => {
      setPendingSaFilter(value)
      startTransition(() =>
        writeParams((sp) => {
          if (value === 'all') sp.delete('sa')
          else sp.set('sa', value)
        }),
      )
    },
    [writeParams],
  )

  const setRowFilter = useCallback(
    (value: ExamRowFilter) => {
      setPendingRowFilter(value)
      startTransition(() =>
        writeParams((sp) => {
          if (value === 'all') sp.delete('filter')
          else sp.set('filter', value)
        }),
      )
    },
    [writeParams],
  )

  const [statusFilter, setStatusFilter] = useState<'all' | 'regular' | 'reliever'>('all')
  const [search, setSearch] = useState('')
  const [groupsPerPage, setGroupsPerPage] = useState<number>(2)
  const [page, setPage] = useState(1)

  const cellKey = (employeeId: string, examKey: string) => `${employeeId}:${examKey}`

  /** Rows with any locally-saved edits folded in. */
  const allRows = useMemo(() => {
    const rows = payload.groups.flatMap((g) => g.rows)
    if (Object.keys(edits).length === 0) return rows
    return rows.map((row) => {
      let touched = false
      const gadc = { ...row.gadc }
      for (const def of payload.defs) {
        const edit = edits[cellKey(row.employeeId, def.examKey)]
        if (edit) {
          touched = true
          gadc[def.examKey] = {
            score: edit.score,
            note: edit.note,
            encodedByName: 'You',
            encodedAt: edit.encodedAt,
          }
        }
      }
      return touched ? { ...row, gadc } : row
    })
  }, [payload.groups, payload.defs, edits])

  // Everything EXCEPT the SA filter, so the per-SA chips can show counts under
  // the lens the user has already set (e.g. "who is still missing scores").
  const rowsBeforeSa = useMemo(
    () =>
      allRows.filter(
        (row) =>
          (statusFilter === 'all' || row.status === statusFilter) &&
          matchesFilter(row, payload.defs, rowFilter) &&
          matchesSearch(row, search),
      ),
    [allRows, statusFilter, rowFilter, search, payload.defs],
  )

  const filteredRows = useMemo(
    () =>
      supervisorFilter === 'all'
        ? rowsBeforeSa
        : rowsBeforeSa.filter((row) => (row.supervisorId ?? '__unassigned__') === supervisorFilter),
    [rowsBeforeSa, supervisorFilter],
  )

  /** One chip per SA: guards under this lens, and how many are fully encoded. */
  const saChips = useMemo(() => {
    const counts = new Map<string, { guards: number; encoded: number }>()
    for (const row of rowsBeforeSa) {
      const key = row.supervisorId ?? '__unassigned__'
      const bucket = counts.get(key) ?? { guards: 0, encoded: 0 }
      bucket.guards++
      if (isFullyEncoded(row, payload.defs)) bucket.encoded++
      counts.set(key, bucket)
    }
    return payload.supervisors
      .map((s) => {
        const key = s.id ?? '__unassigned__'
        // `key` is the filter value; `id` is the employee record behind it, and
        // is null for the Unassigned bucket (which is not a person).
        return { key, id: s.id, name: s.name, ...(counts.get(key) ?? { guards: 0, encoded: 0 }) }
      })
      .filter((chip) => chip.guards > 0 || chip.key === supervisorFilter)
  }, [rowsBeforeSa, payload.supervisors, payload.defs, supervisorFilter])

  const groups = useMemo(
    () => groupBySupervisor(filteredRows, payload.defs, payload.supervisedStoreCounts),
    [filteredRows, payload.defs, payload.supervisedStoreCounts],
  )
  const stats = useMemo(() => computeStats(filteredRows, payload.defs), [filteredRows, payload.defs])

  // The print header names the lens the paper was printed under.
  const printFilters = [
    supervisorFilter !== 'all' &&
      `SA: ${payload.supervisors.find((s) => (s.id ?? '__unassigned__') === supervisorFilter)?.name ?? 'Unassigned'}`,
    statusFilter !== 'all' && STATUS_FILTER_LABEL[statusFilter],
    rowFilter !== 'all' && ROW_FILTER_LABEL[rowFilter],
    search.trim() && `Search "${search.trim()}"`,
  ].filter((x): x is string => Boolean(x))

  const pageCount = Math.max(1, Math.ceil(groups.length / groupsPerPage))
  const safePage = Math.min(page, pageCount)
  const visibleGroups = groups.slice((safePage - 1) * groupsPerPage, safePage * groupsPerPage)
  const visibleGuardCount = visibleGroups.reduce((n, g) => n + g.rows.length, 0)

  // One string, rendered by both the desktop and the mobile pagination bar.
  const summary =
    `Showing supervisors ${groups.length === 0 ? 0 : (safePage - 1) * groupsPerPage + 1}–` +
    `${Math.min(safePage * groupsPerPage, groups.length)} of ${groups.length} · ` +
    `${visibleGuardCount} of ${filteredRows.length} guards` +
    (filteredRows.length !== allRows.length ? ` (filtered from ${allRows.length})` : '')

  const setPeriod = useCallback(
    (periodKey: string) => {
      startTransition(() => writeParams((sp) => sp.set('period', periodKey)))
    },
    [writeParams],
  )

  // ── open quarters ───────────────────────────────────────────
  // Held locally so a toggle re-renders the strip at once, then re-synced from
  // the server on the refresh that follows (same "server wins" idiom as a cell).
  const [openKeys, setOpenKeys] = useState<string[]>(payload.quarterKeys)
  const [syncedQuarters, setSyncedQuarters] = useState(payload.quarterKeys)
  if (syncedQuarters !== payload.quarterKeys) {
    setSyncedQuarters(payload.quarterKeys)
    setOpenKeys(payload.quarterKeys)
  }
  const [managerOpen, setManagerOpen] = useState(false)
  const [periodBusy, setPeriodBusy] = useState<string | null>(null)
  const [periodError, setPeriodError] = useState<string | null>(null)

  const toggleQuarter = useCallback(
    async (period: string, isOpen: boolean) => {
      setPeriodBusy(period)
      setPeriodError(null)
      let res: Awaited<ReturnType<typeof setClientExamPeriodOpen>>
      try {
        res = await setClientExamPeriodOpen({ period, isOpen })
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'exam-summary:toggle-quarter')
        // Rejected (network drop / deploy / crash) — the quarter flag may have landed and
        // setClientExamPeriodOpen no longer revalidates: clear busy, message, repaint once.
        setPeriodBusy(null)
        setPeriodError(actionFailureText(e, 'Quarter change failed — check your connection and try again.'))
        if (!isSignedOutRejection(e)) void safeRefresh()
        return
      }
      // The server answered: a returned error revalidates nothing, so a refresh owed from an earlier rejection runs now.
      const owed = noteServerReached()
      setPeriodBusy(null)
      if (!res.ok) {
        if (owed) void safeRefresh()
        setPeriodError(res.message ?? res.error ?? 'Could not change that quarter.')
        return
      }
      if (res.openPeriods) setOpenKeys(res.openPeriods)
      // Pull the grid, the stats and the resolved period back from the server.
      void safeRefresh({ startTransition })
    },
    [safeRefresh, startTransition],
  )

  const exportHref = useMemo(() => {
    const q = new URLSearchParams({ period: payload.periodKey })
    if (supervisorFilter !== 'all') q.set('sa', supervisorFilter)
    if (statusFilter !== 'all') q.set('status', statusFilter)
    if (rowFilter !== 'all') q.set('filter', rowFilter)
    if (search.trim()) q.set('q', search.trim())
    return `/dashboard/reports/securityassistant/mcdonalds/exam-summary/export?${q.toString()}`
  }, [payload.periodKey, supervisorFilter, statusFilter, rowFilter, search])

  /** Commit one cell. Returns true when the value was accepted. */
  const commitCell = useCallback(
    async (row: ExamGuardRow, def: ClientExamDef, raw: string, previous: string) => {
      const key = cellKey(row.employeeId, def.examKey)
      if (raw.trim() === previous.trim()) return true

      if (def.kind === 'score') {
        const parsed = validateScoreInput(raw, def)
        if (!parsed.ok) {
          setCellStates((s) => ({ ...s, [key]: 'error' }))
          setCellErrors((e) => ({ ...e, [key]: parsed.error }))
          return false
        }
      }

      setCellStates((s) => ({ ...s, [key]: 'saving' }))
      setCellErrors((e) => {
        const next = { ...e }
        delete next[key]
        return next
      })

      const result = await saveClientExamCell({
        employeeId: row.employeeId,
        period: payload.periodKey,
        examKey: def.examKey,
        value: raw,
      })

      if (result.error || !result.saved) {
        setCellStates((s) => ({ ...s, [key]: 'error' }))
        setCellErrors((e) => ({ ...e, [key]: result.message ?? result.error ?? 'Save failed.' }))
        return false
      }

      setEdits((prev) => ({ ...prev, [key]: result.saved! }))
      setCellStates((s) => ({ ...s, [key]: 'saved' }))
      setLastSavedAt(result.saved.encodedAt)
      return true
    },
    [payload.periodKey],
  )

  /** Enter / arrow keys move down the same column, like the spreadsheet does. */
  const focusSibling = useCallback((examKey: string, rowIndex: number, delta: number) => {
    const next = gridRef.current?.querySelector<HTMLElement>(
      `[data-cell="${examKey}"][data-row="${rowIndex + delta}"]`,
    )
    if (next) {
      next.focus()
      if (next instanceof HTMLInputElement || next instanceof HTMLTextAreaElement) next.select()
    }
  }, [])

  // Flat index across the visible page so Enter walks past group headers.
  const rowIndexOf = useMemo(() => {
    const map = new Map<string, number>()
    let i = 0
    for (const group of visibleGroups) for (const row of group.rows) map.set(row.employeeId, i++)
    return map
  }, [visibleGroups])

  const colCount = 3 + payload.defs.length + scoreDefs.length

  // ── jump to the next blank score ────────────────────────────
  // Derived from `groups`, which is downstream of `edits` — so the moment a
  // cell is saved the answer moves to the NEXT gap on its own, and a second
  // press walks forward rather than landing on the cell just filled. It is
  // also downstream of every filter, so the button only ever offers a cell the
  // current filters admit.
  //
  // `groups` is every page, not `visibleGroups`: the helper prefers a gap on
  // the page already on screen and only hops when that page is clean. Passing
  // the visible page alone is what made the button disappear while a dozen
  // blanks sat one page over.
  const nextBlank = useMemo(
    () => findNextBlankScore(groups, payload.defs, groupsPerPage, safePage),
    [groups, payload.defs, groupsPerPage, safePage],
  )
  const jumpIsOffPage = !!nextBlank.target && nextBlank.page !== safePage

  /** Scroll a blank cell clear of the frozen columns and put the cursor in it. */
  const focusBlank = useCallback((target: BlankScoreTarget) => {
    const nodes = document.querySelectorAll<HTMLElement>(
      `[data-employee="${CSS.escape(target.employeeId)}"][data-cell="${CSS.escape(target.examKey)}"]`,
    )
    // The grid and the card list are BOTH mounted at every width — one of them
    // is `display:none`. A hidden element has no `offsetParent`, so this asks
    // the DOM which layout is live rather than re-deriving the breakpoint in
    // JS and hoping the two agree. (The card list also can't be addressed by
    // `data-row` at all: every card hardcodes row 0.)
    const el = Array.from(nodes).find((n) => n.offsetParent !== null) ?? nodes[0]
    if (!el) return

    // Vertical first, horizontal second — `scrollIntoView` can move the grid
    // sideways too, and whatever it decides has to lose to the correction below.
    el.scrollIntoView({ block: 'center', inline: 'nearest' })

    const scroller = gridRef.current
    if (scroller && scroller.contains(el)) {
      // `scrollIntoView` stops as soon as the cell is inside the scroll box —
      // which on this grid means "underneath the 484px of frozen
      // Store/Status/Name columns". Visible to the browser, invisible to the
      // user, and the cursor blinks somewhere they cannot see. Park the cell
      // clear of the frozen block instead.
      const FROZEN = STICKY.name.left + STICKY.name.width
      const PAD = 24
      const box = el.getBoundingClientRect()
      const cellLeft = box.left - scroller.getBoundingClientRect().left + scroller.scrollLeft
      const cellRight = cellLeft + box.width
      if (cellLeft < scroller.scrollLeft + FROZEN + PAD) {
        scroller.scrollLeft = Math.max(0, cellLeft - FROZEN - PAD)
      } else if (cellRight > scroller.scrollLeft + scroller.clientWidth - PAD) {
        scroller.scrollLeft = cellRight - scroller.clientWidth + PAD
      }
    }

    // Focus last, and never let it scroll: the browser's own focus scroll would
    // undo the placement above.
    el.focus({ preventScroll: true })
  }, [])

  /**
   * A jump whose target is not rendered yet.
   *
   * Changing the page is a state update, so the target row does not exist in
   * the DOM at the moment the click is handled — `focusBlank` would find no
   * node and do nothing. Both updates are batched into one render; the effect
   * below then runs after React has committed that render, which is the first
   * moment the row is addressable.
   */
  const [pendingJump, setPendingJump] = useState<BlankScoreTarget | null>(null)

  useEffect(() => {
    if (!pendingJump) return
    setPendingJump(null)
    focusBlank(pendingJump)
  }, [pendingJump, focusBlank])

  const jumpToNextBlank = useCallback(() => {
    const { target, page: targetPage } = nextBlank
    if (!target) return
    if (targetPage !== safePage) {
      setPage(targetPage)
      setPendingJump(target)
      return
    }
    focusBlank(target)
  }, [nextBlank, safePage, focusBlank])

  /**
   * `Alt`+`J` — the same jump, without reaching for the mouse.
   *
   * A chord rather than a bare key, unlike the queue pages' shortcut layer
   * (`components/admin/queue-page/KeyboardShortcutLayer.tsx`), which ignores
   * every keystroke made inside an `<input>`. That is exactly backwards here:
   * an SA encoding a quarter spends the whole session with the cursor in a
   * score box, and "I have finished this cell, take me to the next gap" is a
   * thing you want to say from inside it. A bare key would also be
   * unusable — it would type into the cell.
   *
   * Matched on `e.code`, not `e.key`: macOS turns Option+J into `∆`, so a
   * `key === 'j'` test silently never fires on the machines this is used on.
   */
  useEffect(() => {
    if (!payload.canEdit || !nextBlank.target) return
    function onKey(e: KeyboardEvent) {
      if (!e.altKey || e.ctrlKey || e.metaKey) return
      if (e.code !== 'KeyJ' && e.key.toLowerCase() !== 'j') return
      e.preventDefault()
      jumpToNextBlank()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [payload.canEdit, nextBlank.target, jumpToNextBlank])

  // Option on Apple devices, Alt elsewhere; Alt until the device is known (server + first render).
  const mod = usePlatformModKey()
  useShortcutSection(
    payload.canEdit
      ? { title: 'Exam summary', items: [{ keys: [mod === '⌘' ? '⌥J' : 'Alt+J'], label: 'Jump to the next blank score (works inside a score box)' }] }
      : null,
  )

  /**
   * "encoded 3/12" → show me the other 9. Sets the row filter and the SA chip
   * in one click, which is the pair of controls the user would otherwise have
   * to find at the top of the page and match up by name.
   *
   * ONE `writeParams` for both params rather than calling the two setters:
   * they would each build a URL and the second would win, and now that both
   * filters live in the URL that means half the intent survives. (The shared
   * optimistic copy in `useUrlParams` is built to cope with exactly that, but
   * not needing it is better than relying on it.)
   */
  const showMissingFor = useCallback(
    (supervisorId: string | null) => {
      const sa = supervisorId ?? '__unassigned__'
      setPendingRowFilter('missing_gadc')
      setPendingSaFilter(sa)
      setPage(1)
      startTransition(() =>
        writeParams((sp) => {
          sp.set('filter', 'missing_gadc')
          sp.set('sa', sa)
        }),
      )
    },
    [writeParams],
  )

  return (
    <div className="exam-summary print-root p-4 md:p-6 space-y-4 print:p-0">
      <ExamSummaryPrint
        payload={payload}
        groups={groups}
        scoreDefs={scoreDefs}
        textDefs={textDefs}
        guardCount={filteredRows.length}
        encodedComplete={stats.encodedComplete}
        filters={printFilters}
      />
      {/* Paper gets the compact table above; every on-screen piece (controls,
          stat cards, the paginated card list, the save toast) stays off it. */}
      <style>{`
        @media print {
          @page { size: A4 landscape; margin: 8mm; }
          .exam-summary > :not(.exam-print) { display: none !important; }
          .exam-print-table { break-inside: auto; }
          .exam-print-table thead { display: table-header-group; }
          .exam-print-table tr { break-inside: avoid; }
        }
      `}</style>
      {/* ── header ─────────────────────────────────────────────── */}
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-lg font-bold text-gray-900">GADC Exam Summary</h1>
        <span className="rounded-full bg-red-100 px-2.5 py-0.5 text-[11px] font-semibold text-red-700">
          McDonald&apos;s (GADC)
        </span>
        <span className="inline-flex items-center gap-1.5 rounded-full border border-blue-200 bg-blue-50 px-2.5 py-1 text-[11px] font-semibold text-blue-700">
          {payload.isAdmin
            ? `All stores: ${payload.totalStoreCount}`
            : `Your assigned stores: ${payload.scopedStoreCount} of ${payload.totalStoreCount}`}
        </span>
        {!payload.canEdit && (
          <span className="rounded-full bg-gray-100 px-2.5 py-1 text-[11px] font-semibold text-gray-600">
            Read-only
          </span>
        )}
        <div className="flex-1" />
        <a
          href={exportHref}
          className={`no-print inline-flex items-center rounded-lg border border-gray-200 bg-white px-3 py-1.5 text-xs font-semibold text-gray-800 hover:bg-gray-50 ${TAP}`}
        >
          ⧉ Export GADC sheet (CSV)
        </a>
        <button
          type="button"
          onClick={() => window.print()}
          className={`no-print rounded-lg border border-gray-900 bg-gray-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-gray-800 ${TAP}`}
        >
          Print / PDF
        </button>
      </div>

      <p className="text-xs text-gray-500 max-w-4xl">
        Encode the Google-Forms exam scores from GADC per guard for your stores, side-by-side with
        the same guard&apos;s EWI App exam results (auto-pulled from Training). Grouped by
        supervisor, one row per guard.
        <br />
        <span className="text-gray-400">
          🔒 Store · Status · Guard Name are pulled live from the app&apos;s deployment masterlist
          (not typed here). Wrong store or missing guard? Fix the guard&apos;s deployment and this
          page updates itself.
        </span>
      </p>

      {/* ── controls ───────────────────────────────────────────── */}
      <div className="flex flex-wrap items-center gap-2">
        {/* With a single quarter open the strip is a plain label rather than a
            one-button toggle that goes nowhere. */}
        {openKeys.length > 1 ? (
          <div className="inline-flex max-w-full overflow-x-auto rounded-lg bg-gray-200 p-0.5">
            {openKeys.map((key) => (
              <button
                key={key}
                type="button"
                onClick={() => setPeriod(key)}
                aria-pressed={key === payload.periodKey}
                className={`shrink-0 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${TAP} ${
                  key === payload.periodKey
                    ? 'bg-white text-gray-900 shadow-sm'
                    : 'text-gray-500 hover:text-gray-800'
                }`}
              >
                {quarterLabel(key)}
              </button>
            ))}
          </div>
        ) : (
          <span className="inline-flex rounded-lg bg-gray-200 p-0.5">
            <span
              className={`inline-flex items-center rounded-md bg-white px-3 py-1.5 text-xs font-semibold text-gray-900 shadow-sm ${TAP}`}
            >
              {quarterLabel(openKeys[0] ?? payload.periodKey)}
            </span>
          </span>
        )}

        {payload.canManagePeriods && (
          <button
            type="button"
            onClick={() => setManagerOpen((v) => !v)}
            aria-expanded={managerOpen}
            aria-controls="quarter-manager"
            className={`rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50 ${TAP}`}
          >
            Manage quarters
          </button>
        )}

        <select
          value={statusFilter}
          onChange={(e) => { setStatusFilter(e.target.value as typeof statusFilter); setPage(1) }}
          aria-label="Filter by guard status"
          className={`rounded-lg border border-gray-200 bg-white px-2.5 text-base text-gray-800 lg:text-xs ${TAP_SELECT_LG}`}
        >
          {(Object.keys(STATUS_FILTER_LABEL) as (keyof typeof STATUS_FILTER_LABEL)[]).map((k) => (
            <option key={k} value={k}>{STATUS_FILTER_LABEL[k]}</option>
          ))}
        </select>

        <select
          value={rowFilter}
          onChange={(e) => { setRowFilter(e.target.value as ExamRowFilter); setPage(1) }}
          aria-label="Filter rows"
          className={`rounded-lg border border-gray-200 bg-white px-2.5 text-base text-gray-800 lg:text-xs ${TAP_SELECT_LG}`}
        >
          {(Object.keys(ROW_FILTER_LABEL) as ExamRowFilter[]).map((k) => (
            <option key={k} value={k}>{ROW_FILTER_LABEL[k]}</option>
          ))}
        </select>

        <input
          type="search"
          value={search}
          onChange={(e) => { setSearch(e.target.value); setPage(1) }}
          placeholder="Search guard or store…"
          aria-label="Search guard or store"
          className="min-h-11 w-full rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-base text-gray-800 sm:w-52 lg:min-h-[36px] lg:text-xs touch-manipulation"
        />

        {/* Not admin-gated: encoding is the SA's job, so this is the SA's
            button. It hides itself when there is nothing left to encode under
            the current filters — on ANY page — which doubles as the "this
            quarter is done" signal. */}
        {payload.canEdit && nextBlank.target && (
          <button
            type="button"
            onClick={jumpToNextBlank}
            title={
              `Next blank GADC score — ${nextBlank.target.fullName}` +
              (jumpIsOffPage ? ` (page ${nextBlank.page})` : '') +
              ' · Alt+J'
            }
            aria-keyshortcuts="Alt+J"
            aria-label={
              `Jump to the next blank GADC score, ${nextBlank.target.fullName}` +
              (jumpIsOffPage ? `, on page ${nextBlank.page}` : '') +
              `. ${nextBlank.remaining} blank in this view.`
            }
            className={`inline-flex items-center gap-1.5 rounded-lg border border-orange-300 bg-orange-50 px-3 py-1.5 text-xs font-semibold text-orange-800 hover:bg-orange-100 ${TAP}`}
          >
            ↓ Next blank score
            {/* Say so BEFORE the click, not after: a button that silently
                repaginates the grid reads as a bug the first time it happens. */}
            {jumpIsOffPage && (
              <span className="rounded bg-orange-200/70 px-1.5 text-[10px] font-bold text-orange-900">
                page {nextBlank.page}
              </span>
            )}
            <span className="rounded-full bg-white px-1.5 text-[10px] font-bold text-orange-700">
              {nextBlank.remaining}
            </span>
            {/* Desktop only — the shortcut needs a keyboard, and the card
                layout below `lg` is the phone. */}
            <kbd className="hidden rounded border border-orange-300 bg-white px-1 font-sans text-[9.5px] font-bold text-orange-700 lg:inline">
              Alt+J
            </kbd>
          </button>
        )}
      </div>

      {/* A link to a closed quarter shows what happened instead of silently
          swapping the period out from under it. */}
      {payload.closedRequestLabel && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-x-2 gap-y-1.5 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-800"
        >
          <span>
            <strong className="font-semibold">{payload.closedRequestLabel}</strong> is not open for
            encoding, so this is <strong className="font-semibold">{payload.periodLabel}</strong>.
            Any scores already saved for {payload.closedRequestLabel} are kept.
          </span>
          {payload.canManagePeriods && payload.closedRequest && (
            <button
              type="button"
              disabled={periodBusy === payload.closedRequest}
              onClick={() => void toggleQuarter(payload.closedRequest!, true)}
              className={`rounded-lg border border-amber-300 bg-white px-2.5 py-1 font-semibold text-amber-800 hover:bg-amber-100 disabled:opacity-50 ${TAP}`}
            >
              {periodBusy === payload.closedRequest ? 'Opening…' : `Open ${payload.closedRequestLabel}`}
            </button>
          )}
        </div>
      )}

      {payload.canManagePeriods && managerOpen && (
        <QuarterManager
          id="quarter-manager"
          quarters={payload.manageableQuarters}
          openKeys={openKeys}
          currentKey={payload.periodKey}
          busy={periodBusy}
          error={periodError}
          onToggle={toggleQuarter}
        />
      )}

      {/* ── one chip per SA ────────────────────────────────────── */}
      <div className="flex flex-wrap items-center gap-1.5" aria-label="Filter by Security Assistant">
        <SaChip
          label="All SAs"
          count={rowsBeforeSa.length}
          active={supervisorFilter === 'all'}
          onClick={() => { setSupervisorFilter('all'); setPage(1) }}
        />
        {saChips.map((chip) => (
          <SaChip
            key={chip.key}
            label={chip.name}
            supervisorId={chip.id}
            isAdmin={payload.isAdmin}
            count={chip.guards}
            encoded={chip.encoded}
            active={supervisorFilter === chip.key}
            onClick={() => { setSupervisorFilter(chip.key); setPage(1) }}
          />
        ))}
      </div>

      {/* ── stat cards ─────────────────────────────────────────── */}
      <div className="grid gap-2.5 grid-cols-2 md:grid-cols-3 xl:grid-cols-5">
        <StatCard
          label="Encoding progress"
          value={`${stats.encodedComplete}`}
          suffix={`/ ${stats.guards} guards`}
          progress={stats.guards ? stats.encodedComplete / stats.guards : 0}
          hint="all four exams encoded"
        />
        <StatCard
          label="GADC avg (all exams)"
          value={stats.gadcAvgPct === null ? '—' : `${stats.gadcAvgPct}%`}
          hint={
            stats.gadcPassRate === null
              ? 'nothing encoded yet'
              : `pass rate ${stats.gadcPassRate}% of ${stats.gadcEncodedCells} encoded`
          }
        />
        <StatCard
          label="EWI App taken this qtr"
          value={`${stats.appTakenGuards}`}
          suffix={`/ ${stats.guards}`}
          tone={stats.appTakenGuards < stats.guards ? 'warn' : 'ok'}
          hint={`${stats.guards - stats.appTakenGuards} guards not yet taken`}
        />
        <StatCard
          label="EWI App avg"
          value={stats.appAvgPct === null ? '—' : `${stats.appAvgPct}%`}
          tone="ok"
          hint={
            stats.appPassRate === null ? 'no attempts yet' : `pass rate ${stats.appPassRate}% of taken`
          }
        />
        <StatCard
          label={`Score gaps ≥ ${GAP_THRESHOLD_PTS} pts`}
          value={`${stats.gapGuards}`}
          tone={stats.gapGuards > 0 ? 'warn' : 'ok'}
          hint="GADC vs in-app disagree"
        />
      </div>

      {/* ── legend ─────────────────────────────────────────────── */}
      <div className="flex flex-wrap items-center gap-4 text-[11px] text-gray-500">
        <Legend swatch="bg-orange-50 border-orange-300">GADC Exam (Google Forms) — typed in by SA</Legend>
        <Legend swatch="bg-blue-50 border-blue-300">EWI App Exam — automatic, read-only</Legend>
        <Legend swatch="bg-emerald-50 border-emerald-200">passed</Legend>
        <Legend swatch="bg-red-50 border-red-200">below pass mark</Legend>
        <span className="inline-flex items-center gap-1.5">
          <span className="rounded border border-amber-200 bg-amber-50 px-1.5 py-px text-[10px] font-bold text-amber-700">
            Δ {GAP_THRESHOLD_PTS}
          </span>
          large GADC ↔ app gap
        </span>
        {stats.noAccountGuards > 0 && (
          <span className="text-gray-400">{stats.noAccountGuards} guards have no app account yet</span>
        )}
        {payload.canEdit && (
          <span className="text-gray-400">
            Enter ↵ saves and moves down · Esc cancels ·{' '}
            <span className="hidden lg:inline">
              Alt+J jumps to the next blank score ·{' '}
            </span>
            every cell saves on its own
          </span>
        )}
      </div>

      {payload.emptyScope && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800">
          You have no McDonald&apos;s stores assigned to you yet, so there is nothing to encode.
          Ask an admin to assign your stores on the detachment&apos;s Supervisors tab.
        </div>
      )}

      {/* ── grid (desktop) ─────────────────────────────────────── */}
      {/* The sticky Store/Status/Name block alone is 484px, so the spreadsheet
          layout cannot fit a phone. Below `lg` the same rows render as cards
          (further down) — same data, same editing, one guard at a time. */}
      <div
        ref={gridRef}
        className="hidden overflow-x-auto rounded-xl border border-gray-200 bg-white shadow-sm lg:block"
      >
        {/* `w-max min-w-full`, NOT `w-full min-w-[…]`: a percentage-width table
            whose min-width overflows its scroll container leaves the container's
            scrollWidth short, so the right-most columns become unreachable. */}
        <table className="w-max min-w-full border-separate border-spacing-0 text-center">
          <thead>
            <tr>
              <th
                rowSpan={2}
                style={stickyStyle('store')}
                className="sticky z-30 border-b border-gray-200 bg-gray-50 px-2 py-1.5 text-left align-bottom text-[11px] font-semibold text-gray-500"
              >
                STORE <span title="From the deployment masterlist" className="cursor-help">🔒</span>
              </th>
              <th
                rowSpan={2}
                style={stickyStyle('status')}
                className="sticky z-30 border-b border-gray-200 bg-gray-50 px-2 py-1.5 text-left align-bottom text-[11px] font-semibold text-gray-500"
              >
                STATUS <span title="Derived from the guard's position and duty history" className="cursor-help">🔒</span>
              </th>
              <th
                rowSpan={2}
                style={stickyStyle('name')}
                className="sticky z-30 border-b border-gray-200 bg-gray-50 px-2 py-1.5 text-left align-bottom text-[11px] font-semibold text-gray-500 shadow-[6px_0_8px_-6px_rgba(15,23,42,0.14)]"
              >
                GUARD NAME <span title="From the employee record" className="cursor-help">🔒</span>
              </th>
              <th
                colSpan={payload.defs.length}
                className="border-b border-l-2 border-l-orange-300 border-gray-200 bg-orange-50 px-2 py-1.5 text-[11px] font-bold uppercase tracking-wide text-orange-700"
              >
                GADC Exam (Google Forms) — {payload.periodLabel}
              </th>
              <th
                colSpan={scoreDefs.length}
                className="border-b border-l-2 border-l-blue-300 border-gray-200 bg-blue-50 px-2 py-1.5 text-[11px] font-bold uppercase tracking-wide text-blue-700"
              >
                EWI App Exam — {payload.periodLabel}
              </th>
            </tr>
            <tr>
              {payload.defs.map((def, i) => (
                <th
                  key={`gadc-${def.examKey}`}
                  className={`border-b border-gray-200 bg-gray-50 px-2 py-1.5 text-[11px] font-semibold text-gray-500 ${
                    i === 0 ? 'border-l-2 border-l-orange-300' : ''
                  }`}
                >
                  {def.shortLabel}
                  <span className="block text-[10px] font-normal text-gray-400">
                    {def.kind === 'score' ? `pass ${def.passScore} / ${def.maxScore}` : 'free text'}
                  </span>
                </th>
              ))}
              {scoreDefs.map((def, i) => (
                <th
                  key={`app-${def.examKey}`}
                  className={`border-b border-gray-200 bg-gray-50 px-2 py-1.5 text-[11px] font-semibold text-gray-500 ${
                    i === 0 ? 'border-l-2 border-l-blue-300' : ''
                  }`}
                >
                  {def.shortLabel}
                  <span className="block text-[10px] font-normal text-gray-400">
                    {def.appQuestionCount ?? '—'} items · pass {def.appPassPct ?? 80}%
                  </span>
                </th>
              ))}
            </tr>
          </thead>

          <tbody>
            {visibleGroups.length === 0 && (
              <tr>
                <td colSpan={colCount} className="px-4 py-10 text-sm text-gray-500">
                  No guards match these filters.
                </td>
              </tr>
            )}

            {visibleGroups.map((group) => (
              <FragmentGroup key={group.supervisorId ?? 'unassigned'}>
                <tr>
                  <td
                    colSpan={colCount}
                    className="sticky left-0 border-b border-gray-200 bg-gray-100 px-2.5 py-1.5 text-left text-xs font-bold text-gray-800"
                  >
                    {/* One left-aligned run that rides the horizontal scroll.

                        Two things were wrong with the floated version. The
                        cell spans the whole table (`colSpan={colCount}` — on a
                        full exam bank about 2,000px), so a floated child parks
                        at the far RIGHT of those 2,000px: off-screen until you
                        pan sideways. Survivable while "encoded N/M" was a
                        readout; #961 made it a control, and a control you have
                        to go looking for is worse than one that is merely
                        awkward to read.

                        And the `sticky left-0` on the `<td>` never did
                        anything: a sticky box is clamped inside its containing
                        block, and this cell is exactly as wide as the row it
                        sits in, so its travel is zero. The header simply
                        scrolled out of view like any other cell. Moving the
                        pin onto a `w-fit` wrapper gives it ~1,400px of room,
                        so the supervisor's name, their counts AND the control
                        all stay parked at the left edge however far right the
                        grid is scrolled — which is where the SA is working
                        when the later exam columns are on screen. */}
                    <div className="sticky left-0 flex w-fit items-baseline gap-x-2">
                      <SupervisorLink
                        supervisorId={group.supervisorId}
                        name={group.supervisorName}
                        isAdmin={payload.isAdmin}
                      />
                      <span className="whitespace-nowrap text-[11px] font-normal text-gray-500">
                        {group.rows.length} guards ·{' '}
                        <span
                          title={
                            group.supervisedStoreCount !== null &&
                            group.supervisedStoreCount > group.storeCount
                              ? `${group.supervisedStoreCount - group.storeCount} of this SA's stores have no guard on this list`
                              : undefined
                          }
                        >
                          {group.supervisedStoreCount !== null &&
                          group.supervisedStoreCount !== group.storeCount
                            ? `${group.storeCount} of ${group.supervisedStoreCount} stores`
                            : `${group.storeCount} stores`}
                        </span>{' '}
                        · <EncodedProgress group={group} onShowMissing={showMissingFor} /> · app
                        taken {group.appTaken}/{group.rows.length}
                      </span>
                    </div>
                  </td>
                </tr>

                {group.rows.map((row) => {
                  const rowIndex = rowIndexOf.get(row.employeeId) ?? 0
                  return (
                    <tr key={row.employeeId} className="group/row">
                      <td
                        style={stickyStyle('store')}
                        className="sticky z-10 whitespace-normal border-b border-gray-200 bg-white px-2 py-1.5 text-left text-xs text-gray-700 group-hover/row:bg-blue-50/40"
                        title={
                          row.coveredStoreNames.length > 1
                            ? `Covered this quarter: ${row.coveredStoreNames.join(', ')}`
                            : undefined
                        }
                      >
                        <StoreCellLinks refs={row.storeRefs} isAdmin={payload.isAdmin} />
                      </td>
                      <td
                        style={stickyStyle('status')}
                        className="sticky z-10 border-b border-gray-200 bg-white px-2 py-1.5 text-left group-hover/row:bg-blue-50/40"
                      >
                        <span
                          title={
                            row.statusSource === 'duty'
                              ? 'Derived from the stores this guard actually worked this quarter'
                              : row.statusSource === 'position'
                                ? 'From the guard’s position on their employee record'
                                : 'No duty recorded this quarter — defaults to Regular'
                          }
                          className={`rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${
                            row.status === 'reliever'
                              ? 'bg-violet-100 text-violet-700'
                              : 'bg-gray-100 text-gray-600'
                          }`}
                        >
                          {row.status === 'reliever' ? 'Fixed Reliever' : 'Regular'}
                        </span>
                      </td>
                      <td
                        style={stickyStyle('name')}
                        className="sticky z-10 border-b border-gray-200 bg-white px-2 py-1.5 text-left text-[12.5px] font-semibold text-gray-900 shadow-[6px_0_8px_-6px_rgba(15,23,42,0.14)] group-hover/row:bg-blue-50/40"
                      >
                        {/* The guard code is INSIDE the link (see GuardNameLink);
                            the BORROWED badge deliberately is not — it is a
                            state of this row, not part of the guard's identity,
                            and it would widen the target for no reason. */}
                        <GuardNameLink row={row} isAdmin={payload.isAdmin} />
                        {row.borrowedIn && (
                          <span
                            title="Assigned to another detachment, but worked this store during the quarter"
                            className="ml-1.5 rounded bg-sky-50 px-1 py-px text-[9.5px] font-bold text-sky-700"
                          >
                            BORROWED
                          </span>
                        )}
                        <EmploymentChip status={row.employmentStatus} />
                      </td>

                      {payload.defs.map((def, i) => (
                        <td
                          key={`g-${def.examKey}`}
                          className={`border-b border-gray-200 px-2 py-1.5 ${
                            i === 0 ? 'border-l-2 border-l-orange-200' : ''
                          }`}
                        >
                          <EditableCell
                            row={row}
                            def={def}
                            rowIndex={rowIndex}
                            state={cellStates[cellKey(row.employeeId, def.examKey)] ?? 'idle'}
                            error={cellErrors[cellKey(row.employeeId, def.examKey)]}
                            disabled={!row.editable}
                            onCommit={commitCell}
                            onMove={focusSibling}
                          />
                        </td>
                      ))}

                      {scoreDefs.map((def, i) => (
                        <td
                          key={`a-${def.examKey}`}
                          className={`border-b border-gray-200 px-2 py-1.5 ${
                            i === 0 ? 'border-l-2 border-l-blue-200' : ''
                          }`}
                        >
                          <AppScoreCell
                            cell={row.app[def.examKey]}
                            gapPts={cellGapPts(row.gadc[def.examKey]?.score ?? null, def, row.app[def.examKey])}
                          />
                        </td>
                      ))}
                    </tr>
                  )
                })}
              </FragmentGroup>
            ))}
          </tbody>
        </table>

        <PaginationBar
          summary={summary}
          safePage={safePage}
          pageCount={pageCount}
          groupsPerPage={groupsPerPage}
          onPerPage={(n) => { setGroupsPerPage(n); setPage(1) }}
          onPage={setPage}
        />
      </div>

      {/* ── cards (mobile) ─────────────────────────────────────── */}
      <div className="space-y-3 lg:hidden">
        {visibleGroups.length === 0 && (
          <div className="rounded-xl border border-gray-200 bg-white px-4 py-8 text-center text-sm text-gray-500">
            No guards match these filters.
          </div>
        )}

        {visibleGroups.map((group) => (
          <section
            key={group.supervisorId ?? 'unassigned'}
            className="overflow-hidden rounded-xl border border-gray-200 bg-white shadow-sm"
          >
            <header className="border-b border-gray-200 bg-gray-100 px-3 py-2">
              <p className="text-xs font-bold text-gray-800">
                <SupervisorLink
                  supervisorId={group.supervisorId}
                  name={group.supervisorName}
                  isAdmin={payload.isAdmin}
                />
              </p>
              <p className="mt-0.5 text-[11px] text-gray-500">
                {group.rows.length} guards ·{' '}
                {group.supervisedStoreCount !== null && group.supervisedStoreCount !== group.storeCount
                  ? `${group.storeCount} of ${group.supervisedStoreCount} stores`
                  : `${group.storeCount} stores`}{' '}
                · <EncodedProgress group={group} onShowMissing={showMissingFor} /> · app taken{' '}
                {group.appTaken}/{group.rows.length}
              </p>
            </header>
            <ul className="divide-y divide-gray-200">
              {group.rows.map((row) => (
                <GuardCard
                  key={row.employeeId}
                  row={row}
                  defs={payload.defs}
                  isAdmin={payload.isAdmin}
                  cellStates={cellStates}
                  cellErrors={cellErrors}
                  cellKey={cellKey}
                  onCommit={commitCell}
                />
              ))}
            </ul>
          </section>
        ))}

        <div className="rounded-xl border border-gray-200 bg-white shadow-sm">
          <PaginationBar
            summary={summary}
            safePage={safePage}
            pageCount={pageCount}
            groupsPerPage={groupsPerPage}
            onPerPage={(n) => { setGroupsPerPage(n); setPage(1) }}
            onPage={setPage}
          />
        </div>
      </div>

      {lastSavedAt && (
        <div className="fixed inset-x-4 bottom-4 z-40 flex items-center justify-center gap-2 rounded-lg bg-gray-900 px-4 py-2.5 text-center text-xs font-semibold text-white shadow-lg sm:inset-x-auto sm:bottom-5 sm:right-6 sm:justify-start sm:text-left">
          <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-400" />
          All changes saved · last edit {formatPhtDateTime(lastSavedAt, 'monthDay')}
        </div>
      )}

      {textDefs.length > 0 && (
        <p className="text-[11px] text-gray-400">
          RGM Performance Feedback is free text — it is exported to the GADC sheet as typed.
        </p>
      )}
    </div>
  )
}

/* ── print face ─────────────────────────────────────────────── */

/** App column on paper: "52/60 87%", or why there is no score. */
function appPrintText(cell: AppExamCell | undefined): string {
  if (!cell || cell.state === 'no_app_exam') return ''
  if (cell.state === 'taken') return `${cell.correct}/${cell.total} ${cell.scorePct}%`
  if (cell.state === 'prior') return `${quarterShortLabel(cell.periodKey)} ${cell.scorePct}%`
  return cell.state === 'no_account' ? 'no acct' : '—'
}

/**
 * The paper version of the page: one compact landscape table per supervisor
 * covering EVERY guard the current filters match — not just the on-screen
 * page of 2 supervisors, and none of the controls. The interactive layout is
 * hidden in print (see the style block in ExamSummaryClient).
 */
function ExamSummaryPrint({
  payload,
  groups,
  scoreDefs,
  textDefs,
  guardCount,
  encodedComplete,
  filters,
}: {
  payload: ExamSummaryPayload
  groups: ExamSupervisorGroup[]
  scoreDefs: ClientExamDef[]
  textDefs: ClientExamDef[]
  guardCount: number
  encodedComplete: number
  filters: string[]
}) {
  // A free-text column (RGM feedback) prints only when some guard on the
  // paper has an entry — an all-blank column just steals width from names.
  const printTextDefs = textDefs.filter((d) =>
    groups.some((g) => g.rows.some((r) => (r.gadc[d.examKey]?.note ?? '').trim() !== '')),
  )
  return (
    <section className="exam-print hidden print:block text-black">
      <PrintOnlyHeader
        title="GADC Exam Summary — McDonald's"
        meta={[
          quarterLabel(payload.periodKey),
          payload.isAdmin
            ? `All stores (${payload.totalStoreCount})`
            : `Assigned stores: ${payload.scopedStoreCount} of ${payload.totalStoreCount}`,
          `${guardCount} guards · ${encodedComplete} fully encoded`,
          filters.length > 0 ? `Filters: ${filters.join(', ')}` : 'No filters',
        ]}
      />
      <p className="mb-2 text-[8.5px] text-gray-700">
        Each exam shows the GADC score typed in by the SA, then the EWI App result. <b>✗</b> = below the pass
        mark · <b>Δ</b> = GADC and app differ by {GAP_THRESHOLD_PTS}+ points · &quot;no acct&quot; = guard has no app account.
      </p>
      {groups.length === 0 && <p className="text-[10px]">No guards match the current filters.</p>}
      {groups.map((g) => (
        <table key={g.supervisorId ?? '__unassigned__'} className="exam-print-table mb-3 w-full border-collapse text-[8.5px]">
          <thead>
            <tr>
              <th colSpan={4 + scoreDefs.length * 2 + printTextDefs.length} className="border border-black bg-gray-200 px-1 py-0.5 text-left text-[9.5px]">
                {g.supervisorName} — {g.rows.length} guards · {g.storeCount} stores · encoded {g.encodedComplete}/{g.rows.length} · app taken {g.appTaken}/{g.rows.length}
              </th>
            </tr>
            <tr>
              <th rowSpan={2} className="border border-black px-1">#</th>
              <th rowSpan={2} className="border border-black px-1 text-left">Guard</th>
              <th rowSpan={2} className="border border-black px-1 text-left">Store</th>
              <th rowSpan={2} className="border border-black px-1">Status</th>
              {scoreDefs.map((d) => (
                <th key={d.examKey} colSpan={2} className="border border-black px-1">
                  {d.shortLabel}
                  {d.passScore !== null && d.maxScore !== null && (
                    <span className="font-normal"> (pass {d.passScore}/{d.maxScore})</span>
                  )}
                </th>
              ))}
              {printTextDefs.map((d) => (
                <th key={d.examKey} rowSpan={2} className="border border-black px-1 text-left">{d.shortLabel}</th>
              ))}
            </tr>
            <tr>
              {scoreDefs.map((d) => (
                <Fragment key={d.examKey}>
                  <th className="border border-black px-1 font-normal">GADC</th>
                  <th className="border border-black px-1 font-normal">App</th>
                </Fragment>
              ))}
            </tr>
          </thead>
          <tbody>
            {g.rows.map((row, i) => {
              const chip = employmentChipLabel(row.employmentStatus)
              return (
                <tr key={row.employeeId}>
                  <td className="border border-black px-1 text-center">{i + 1}</td>
                  <td className="border border-black px-1">
                    {row.fullName}
                    {row.guardCode && <span className="text-gray-600"> {row.guardCode}</span>}
                    {chip && <span className="font-semibold"> [{chip}]</span>}
                  </td>
                  <td className="border border-black px-1">{row.storeLabel}</td>
                  <td className="border border-black px-1 text-center">{row.status === 'reliever' ? 'Reliever' : 'Regular'}</td>
                  {scoreDefs.map((d) => {
                    const score = row.gadc[d.examKey]?.score ?? null
                    const failed = isPassingScore(score, d.passScore) === false
                    const app = row.app[d.examKey]
                    const appFailed = app?.state === 'taken' && !app.passed
                    const gap = cellGapPts(score, d, app)
                    return (
                      <Fragment key={d.examKey}>
                        <td className={`border border-black px-1 text-center ${failed ? 'font-bold' : ''}`}>
                          {score === null ? '—' : score}{failed && ' ✗'}
                        </td>
                        <td className={`border border-black px-1 text-center ${appFailed ? 'font-bold' : ''}`}>
                          {appPrintText(app)}{appFailed && ' ✗'}
                          {gap !== null && gap >= GAP_THRESHOLD_PTS && <b> Δ{gap}</b>}
                        </td>
                      </Fragment>
                    )
                  })}
                  {printTextDefs.map((d) => (
                    <td key={d.examKey} className="border border-black px-1">{row.gadc[d.examKey]?.note ?? ''}</td>
                  ))}
                </tr>
              )
            })}
          </tbody>
        </table>
      ))}
    </section>
  )
}

/* ── pieces ─────────────────────────────────────────────────── */

function FragmentGroup({ children }: { children: React.ReactNode }) {
  return <>{children}</>
}

/**
 * The deep-link treatment shared by the Store and Guard Name cells, in both the
 * grid and the card list.
 *
 * The `before:` hit-slop is the `Doc201Chip` idiom
 * (`app/dashboard/supervisors-portal/roster/TableCells.tsx`): it widens the
 * touch target on the phone card list WITHOUT growing the line. A `min-h`
 * target is wrong here in both layouts — a fixed reliever's Store cell puts
 * several links side by side on ONE line, and the grid's frozen columns are
 * deliberately dense. It switches off at `lg`, the same breakpoint at which the
 * card list hands over to the grid.
 */
/**
 * The structure half — hit-slop, hover, touch — with NO colour of its own, so a
 * link that wraps two differently-coloured runs of text (the guard name and its
 * grey guard code) can colour each child directly instead of fighting the
 * anchor's own `text-*` class. Two `text-*` utilities on the same element are
 * decided by stylesheet order, not by which one you wrote last, so "put the
 * override on the child" is the only version that is not luck.
 */
const LINK_STRUCT =
  'relative hover:underline touch-manipulation ' +
  "before:absolute before:content-[''] before:-top-2.5 before:-bottom-2.5 " +
  'before:-left-1 before:-right-1 lg:before:hidden'

/** The plain single-colour link — every deep link on this page but the guard name. */
const LINK_CLS = `text-blue-700 ${LINK_STRUCT}`

/**
 * Why a blank row is blank, when the reason is the guard rather than the SA.
 *
 * An SA working down this sheet needs to know which empty cells are worth
 * chasing. A guard on sick leave is reachable next week; a guard held on the
 * roster by an already-encoded score while AWOL never will be. Without the
 * badge both look like ordinary unfilled rows and the SA burns time on the
 * second kind.
 *
 * Renders nothing for the ~189 of 192 rows whose guard is plainly at post —
 * `employmentChipLabel` returns null for `on_duty`, `borrowed` and the
 * in-process statuses, because a badge on nearly every row is noise.
 *
 * Amber rather than red: this is context for the encoder, not an error. AWOL
 * gets the stronger rose tint because it is the one state where the row is
 * genuinely unfillable — everything else merely delays it.
 *
 * Exported alongside `GuardNameLink` so the tests can pin it without mounting
 * the grid. Used by BOTH layouts (grid cell + card) so the two can never
 * disagree about what a row says.
 */
export function EmploymentChip({ status }: { status: string | null }) {
  const label = employmentChipLabel(status)
  if (!label) return null
  const isAwol = label === 'AWOL'
  return (
    <span
      title={
        isAwol
          ? 'This guard is AWOL — they are on the sheet only because a score was already encoded, and cannot be asked to sit the exam.'
          : `This guard is currently ${label.toLowerCase()} — a blank score here may not be chaseable yet.`
      }
      className={`ml-1.5 rounded px-1 py-px text-[9.5px] font-bold ${
        isAwol ? 'bg-rose-50 text-rose-700' : 'bg-amber-50 text-amber-700'
      }`}
    >
      {label}
    </span>
  )
}

/**
 * Guard name **and guard code** → the 201 profile's Training tab.
 *
 * ONE anchor around both, never two adjacent ones: `LINK_STRUCT`'s hit-slop
 * reaches 10px above and below the text and 4px to either side, so a name link
 * and a code link sitting on the same line would have overlapping targets and
 * the code would silently steal taps aimed at the end of the name. Wrapping
 * both in a single link is the only arrangement where the whole "Dela Cruz,
 * Juan EW-1234" run is one unambiguous target.
 *
 * `?tab=training` rather than Overview: this page exists to compare a guard's
 * GADC score against their in-app exam result, and Training is the tab holding
 * the other half of that comparison. The profile's `normalizeTabParam` matches
 * the slug to the client-side Training tab, whose data is loaded on every
 * profile render, so the deep link costs no extra fetch. Precedent for the
 * shape: `discipline-cases/CaseDrawer.tsx`'s `?tab=discipline-information`.
 *
 * Admin-only: `/dashboard/admin/**` is gated, so an SA following the link would
 * only bounce off the gate — SAs keep the plain text they have today, byte for
 * byte, because the code renders in the same span on both branches.
 *
 * Exported (with `StoreCellLinks` / `SupervisorLink`) only so
 * `__tests__/exam-summary-links.test.tsx` can pin that gate without mounting
 * the whole grid.
 */
export function GuardNameLink({
  row,
  isAdmin,
  codeClassName = 'ml-1.5 text-[10px] font-normal text-gray-400',
}: {
  row: ExamGuardRow
  isAdmin: boolean
  /**
   * The grid leans on `ml-1.5`; the card used to get its gap from the parent's
   * `gap-x-2`, which no longer applies now that the code lives inside the link.
   */
  codeClassName?: string
}) {
  const code = row.guardCode ? <span className={codeClassName}>{row.guardCode}</span> : null
  if (!isAdmin) {
    return (
      <>
        {row.fullName}
        {code}
      </>
    )
  }
  return (
    // tap-ok: hit-slop rather than min-height — see LINK_STRUCT.
    <Link
      href={`/dashboard/admin/human-resources/employees/${row.employeeId}?tab=training`}
      title={`Open ${row.fullName} — Training tab`}
      className={LINK_STRUCT}
    >
      <span className="text-blue-700">{row.fullName}</span>
      {code}
    </Link>
  )
}

/**
 * Supervisor name → their own 201 profile.
 *
 * Both surfaces that name an SA — the group header and the filter chip — are
 * one click from the record that says which stores they hold, so both link.
 * `supervisorId` is null only for the "Unassigned" bucket, which is not a
 * person and stays plain text for everyone.
 */
export function SupervisorLink({
  supervisorId,
  name,
  isAdmin,
  linkClassName = LINK_CLS,
}: {
  supervisorId: string | null
  name: string
  isAdmin: boolean
  linkClassName?: string
}) {
  if (!isAdmin || !supervisorId) return <>{name}</>
  return (
    // tap-ok: hit-slop rather than min-height — see LINK_STRUCT.
    <Link
      href={`/dashboard/admin/human-resources/employees/${supervisorId}`}
      title={`Open ${name}'s profile`}
      className={linkClassName}
    >
      {name}
    </Link>
  )
}

/**
 * Store name(s) → the detachment record.
 *
 * A fixed reliever's cell names every store they covered this quarter, so each
 * name links to its own detachment rather than the whole cell carrying one
 * link. The rendered text is identical to `row.storeLabel` either way, so the
 * SA (plain text) and the admin (links) read the same cell.
 *
 * `?tab=manhours` lands on the store's Authorized Manhours tab — the question
 * you actually have when a store's guards are short on exam scores is how many
 * guards that store is authorized to run. `DetachmentForm` reads `?tab=` on
 * mount and `manhours` is one of its tab ids; the same deep link is already in
 * use from `DetachmentRowActions.tsx` and `DetachmentCommandDrawer.tsx`.
 */
export function StoreCellLinks({ refs, isAdmin }: { refs: ExamStoreRef[]; isAdmin: boolean }) {
  if (!isAdmin) return <>{refs.map((r) => r.name).join(' / ')}</>
  return (
    <>
      {refs.map((ref, i) => (
        <Fragment key={ref.id ?? `unlinked-${i}`}>
          {i > 0 && ' / '}
          {ref.id ? (
            // tap-ok: hit-slop rather than min-height — see LINK_STRUCT.
            <Link
              href={`/dashboard/admin/clients/detachments/${ref.id}?tab=manhours`}
              title={`Open ${ref.name} — Authorized Manhours`}
              className={LINK_CLS}
            >
              {ref.name}
            </Link>
          ) : (
            ref.name
          )}
        </Fragment>
      ))}
    </>
  )
}

/**
 * "encoded 3/12" in a group header, as a one-click way to see the other 9.
 *
 * Clicking sets the row filter to Missing GADC score AND selects this SA's
 * chip — the two controls that together answer "what is left for this
 * supervisor", which the header is already reporting a number for.
 *
 * NOT admin-gated: it is a filter, not a record. It is a button rather than an
 * anchor because the row filter is component state, not a URL param — the SA
 * chip is URL-backed and does move, so a reload keeps the supervisor and drops
 * back to All rows, which is the honest reflection of what is actually stored.
 *
 * A fully-encoded group renders the same text as plain text: a control that
 * filters to an empty list is worse than no control.
 */
function EncodedProgress({
  group,
  onShowMissing,
}: {
  group: ExamSupervisorGroup
  onShowMissing: (supervisorId: string | null) => void
}) {
  const missing = group.rows.length - group.encodedComplete
  const text = `encoded ${group.encodedComplete}/${group.rows.length}`
  if (missing <= 0) return <>{text}</>
  return (
    // tap-ok: hit-slop rather than min-height — see LINK_STRUCT. This sits
    // inline in a dense group-header line, exactly like the name/store links.
    <button
      type="button"
      onClick={() => onShowMissing(group.supervisorId)}
      title={`Show only ${group.supervisorName}'s ${missing} guard${missing === 1 ? '' : 's'} still missing a GADC score`}
      className={`${LINK_CLS} font-normal`}
    >
      {text}
    </button>
  )
}

/**
 * Open / close the quarters this page offers — admin only.
 *
 * Which quarters exist is a client-calendar decision, so it is data
 * (`client_exam_periods`), not a deploy. Closing hides the tab and refuses new
 * encoding; it never deletes scores, which is why the copy says so out loud.
 */
function QuarterManager({
  id,
  quarters,
  openKeys,
  currentKey,
  busy,
  error,
  onToggle,
}: {
  id: string
  quarters: string[]
  openKeys: string[]
  currentKey: string
  busy: string | null
  error: string | null
  onToggle: (period: string, isOpen: boolean) => Promise<void>
}) {
  const lastOpen = openKeys.length <= 1
  return (
    <div id={id} className="rounded-xl border border-gray-200 bg-white p-3.5 shadow-sm">
      <p className="text-xs font-semibold text-gray-800">Quarters shown on this page</p>
      <p className="mt-0.5 text-[11px] text-gray-500">
        Only open quarters get a tab, and only open quarters can be encoded. Closing a quarter keeps
        every score already saved in it — reopen it and they are all still there.
      </p>

      {error && (
        <p role="alert" className="mt-2 rounded-lg bg-red-50 px-2.5 py-1.5 text-[11px] font-medium text-red-700">
          {error}
        </p>
      )}

      <ul className="mt-2.5 grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
        {quarters.map((key) => {
          const isOpen = openKeys.includes(key)
          const isCurrent = key === currentKey
          // Never strand the page with no quarter to show.
          const blocked = isOpen && lastOpen
          return (
            <li
              key={key}
              className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-2 ${
                isOpen ? 'border-emerald-200 bg-emerald-50/60' : 'border-gray-200 bg-white'
              }`}
            >
              <span className="min-w-0">
                <span className="block truncate text-xs font-semibold text-gray-900">
                  {quarterLabel(key)}
                </span>
                <span className="text-[10.5px] text-gray-500">
                  {isOpen ? 'Open for encoding' : 'Hidden'}
                  {isCurrent && ' · showing now'}
                </span>
              </span>
              {/* tap-ok: hand-rolled 44px that reverts to a PINNED lg:min-h-[32px],
                  not TAP_LG's min-h-0 — this pill sits in a fixed-height quarter
                  row on the desktop grid and has to match its siblings there. */}
              <button
                type="button"
                disabled={busy === key || blocked}
                title={blocked ? 'At least one quarter has to stay open.' : undefined}
                onClick={() => void onToggle(key, !isOpen)}
                className={`min-h-[44px] shrink-0 rounded-lg border px-2.5 py-1 text-[11px] font-semibold disabled:opacity-50 lg:min-h-[32px] ${
                  isOpen
                    ? 'border-gray-200 bg-white text-gray-700 hover:bg-gray-50'
                    : 'border-gray-900 bg-gray-900 text-white hover:bg-gray-800'
                }`}
              >
                {busy === key ? '…' : isOpen ? 'Close' : 'Open'}
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function PaginationBar({
  summary,
  safePage,
  pageCount,
  groupsPerPage,
  onPerPage,
  onPage,
}: {
  summary: string
  safePage: number
  pageCount: number
  groupsPerPage: number
  onPerPage: (n: number) => void
  onPage: (n: number) => void
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs text-gray-500">
      <span>{summary}</span>
      <div className="flex flex-wrap items-center gap-2">
        {/* Deliberately spelled out rather than TAP_SELECT_LG: this pager wants a
            32px desktop size, one step smaller than the filter selects' pinned
            36px — TAP_SELECT_LG's `lg:h-9` would compete with a second `lg:h-*`
            appended after it (stylesheet order decides the winner, not
            attribute order), so the literal-height escape hatch is correct
            here rather than composing the constant with an override. */}
        <select
          value={groupsPerPage}
          onChange={(e) => onPerPage(Number(e.target.value))}
          aria-label="Supervisors per page"
          className="h-11 rounded-md border border-gray-200 bg-white px-1.5 text-base lg:h-8 lg:text-xs touch-manipulation"
        >
          {GROUPS_PER_PAGE_OPTIONS.map((n) => (
            <option key={n} value={n}>
              {n === 999 ? 'All SAs' : `${n} per page`}
            </option>
          ))}
        </select>
        <div className="flex flex-wrap gap-1">
          <PageButton disabled={safePage === 1} onClick={() => onPage(safePage - 1)}>‹</PageButton>
          {Array.from({ length: pageCount }, (_, i) => i + 1).map((n) => (
            <PageButton key={n} current={n === safePage} onClick={() => onPage(n)}>
              {n}
            </PageButton>
          ))}
          <PageButton disabled={safePage === pageCount} onClick={() => onPage(safePage + 1)}>›</PageButton>
        </div>
      </div>
    </div>
  )
}

/**
 * One guard, for the phone. The spreadsheet's columns become labelled rows:
 * the GADC input an SA types into, with the guard's in-app result beside it so
 * the comparison the page exists for survives the narrow layout.
 */
function GuardCard({
  row,
  defs,
  isAdmin,
  cellStates,
  cellErrors,
  cellKey,
  onCommit,
}: {
  row: ExamGuardRow
  defs: ClientExamDef[]
  isAdmin: boolean
  cellStates: Record<string, CellState>
  cellErrors: Record<string, string>
  cellKey: (employeeId: string, examKey: string) => string
  onCommit: (row: ExamGuardRow, def: ClientExamDef, raw: string, previous: string) => Promise<boolean>
}) {
  return (
    <li className="px-3 py-3">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        {/* The code used to be a sibling flex item taking its gap from
            `gap-x-2`; it now lives inside the name link, so it carries the
            equivalent `ml-2` itself. */}
        <span className="text-[13px] font-semibold text-gray-900">
          <GuardNameLink
            row={row}
            isAdmin={isAdmin}
            codeClassName="ml-2 text-[10px] font-normal text-gray-400"
          />
        </span>
        <span
          className={`rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${
            row.status === 'reliever' ? 'bg-violet-100 text-violet-700' : 'bg-gray-100 text-gray-600'
          }`}
        >
          {row.status === 'reliever' ? 'Fixed Reliever' : 'Regular'}
        </span>
        {row.borrowedIn && (
          <span className="rounded bg-sky-50 px-1 py-px text-[9.5px] font-bold text-sky-700">
            BORROWED
          </span>
        )}
        <EmploymentChip status={row.employmentStatus} />
      </div>
      <p className="mt-0.5 text-[11px] text-gray-500">
        🔒 <StoreCellLinks refs={row.storeRefs} isAdmin={isAdmin} />
      </p>

      {/* The card has no colour-banded headers to lean on, so name the two
          banks once per guard — otherwise the right-hand figures read as a
          second score the SA is meant to type. */}
      <div className="mt-2 flex items-center gap-2 px-2 text-[9.5px] font-bold uppercase tracking-wide">
        <span className="flex-1 text-gray-400">Exam</span>
        <span className="w-16 shrink-0 text-center text-orange-600">GADC</span>
        <span className="w-[86px] shrink-0 text-center text-blue-600">EWI App</span>
      </div>

      <div className="mt-1 space-y-1.5">
        {defs.map((def) => {
          // A phone has no arrow keys and Enter should not jump the page — the
          // card commits in place (NO_MOVE).
          const cell = (
            <EditableCell
              row={row}
              def={def}
              rowIndex={0}
              state={cellStates[cellKey(row.employeeId, def.examKey)] ?? 'idle'}
              error={cellErrors[cellKey(row.employeeId, def.examKey)]}
              disabled={!row.editable}
              onCommit={onCommit}
              onMove={NO_MOVE}
              touch
            />
          )

          // Free text gets its own full-width row; a 150px box beside a label
          // is unusable on a 375px screen.
          if (def.kind === 'text') {
            return (
              <div key={def.examKey} className="rounded-lg bg-gray-50 px-2 py-1.5">
                <span className="block text-[11px] font-semibold text-gray-700">
                  {def.shortLabel}
                </span>
                <div className="mt-1">{cell}</div>
              </div>
            )
          }

          return (
            <div
              key={def.examKey}
              className="flex items-center gap-2 rounded-lg bg-gray-50 px-2 py-1.5"
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[11px] font-semibold text-gray-700">
                  {def.shortLabel}
                </span>
                <span className="text-[10px] text-gray-400">
                  pass {def.passScore} / {def.maxScore}
                </span>
              </span>
              {cell}
              <span className="w-[86px] shrink-0 border-l border-gray-200 pl-2 text-center">
                <AppScoreCell
                  cell={row.app[def.examKey]}
                  gapPts={cellGapPts(row.gadc[def.examKey]?.score ?? null, def, row.app[def.examKey])}
                />
              </span>
            </div>
          )
        })}
      </div>
    </li>
  )
}

/** Stable no-op so the card's EditableCell doesn't re-render on every parent tick. */
const NO_MOVE = () => {}

function PageButton({
  children,
  current,
  disabled,
  onClick,
}: {
  children: React.ReactNode
  current?: boolean
  disabled?: boolean
  onClick: () => void
}) {
  return (
    // tap-ok: hand-rolled 44px square that reverts to a PINNED lg:min-w-[28px],
    // not TAP_ICON_LG's min-w-0 — these are the pager's «/‹/›/» glyph buttons and
    // they have to stay a matched set of fixed-width squares on the desktop grid.
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={`min-h-[44px] min-w-[44px] rounded-md border px-2 py-1 text-xs lg:min-h-0 lg:min-w-[28px] lg:px-1.5 ${
        current
          ? 'border-gray-900 bg-gray-900 text-white'
          : 'border-gray-200 bg-white text-gray-800 hover:bg-gray-50 disabled:opacity-40'
      }`}
    >
      {children}
    </button>
  )
}

/**
 * One SA's filter chip — and, for an admin, a way into that SA's own record.
 *
 * The chip is two targets in one pill rather than one: an anchor nested inside
 * a button is invalid HTML and a browser will not give you both behaviours, so
 * the filter stays a `<button>` and the profile becomes a sibling `<Link>`,
 * with the border and background lifted onto the wrapper so it still reads as a
 * single chip. `items-stretch` makes the ↗ target exactly as tall as the
 * button, which is `TAP_LG`'s 44px on a phone — so it needs no tap sizing of
 * its own.
 *
 * `supervisorId` is null for "All SAs" and for the Unassigned bucket; both keep
 * the plain single-target chip they have today.
 */
function SaChip({
  label,
  supervisorId,
  isAdmin,
  count,
  encoded,
  active,
  onClick,
}: {
  label: string
  supervisorId?: string | null
  isAdmin?: boolean
  count: number
  encoded?: number
  active: boolean
  onClick: () => void
}) {
  // Surname only — "Puleya, Pugufo E." is too wide for a chip row of eight.
  const short = label.includes(',') ? label.split(',')[0] : label
  const done = encoded !== undefined && count > 0 && encoded === count
  const showProfile = !!isAdmin && !!supervisorId
  return (
    <span
      className={`inline-flex items-stretch overflow-hidden rounded-full border transition-colors ${
        active
          ? 'border-orange-600 bg-orange-600 text-white'
          : 'border-gray-200 bg-white text-gray-700 hover:border-gray-300'
      }`}
    >
      <button
        type="button"
        onClick={onClick}
        aria-pressed={active}
        title={encoded === undefined ? label : `${label} — ${encoded} of ${count} fully encoded`}
        className={`inline-flex items-center gap-1.5 px-3 py-1 text-[11.5px] font-semibold ${TAP} lg:px-2.5 ${
          active ? '' : 'hover:bg-gray-50'
        }`}
      >
        {short}
        <span className={active ? 'text-orange-100' : 'text-gray-400'}>{count}</span>
        {encoded !== undefined && (
          <span
            className={`rounded-full px-1.5 text-[10px] font-bold ${
              active
                ? 'bg-white/20 text-white'
                : done
                  ? 'bg-emerald-50 text-emerald-700'
                  : 'bg-amber-50 text-amber-700'
            }`}
          >
            {encoded}/{count}
          </span>
        )}
      </button>
      {showProfile && (
        // tap-ok: `items-stretch` gives this the button's TAP_LG height (44px
        // on a phone) — a min-height here would only fight it.
        <Link
          href={`/dashboard/admin/human-resources/employees/${supervisorId}`}
          title={`Open ${label}'s profile`}
          aria-label={`Open ${label}'s profile`}
          className={`inline-flex items-center border-l px-2 text-[11px] font-semibold touch-manipulation ${
            active
              ? 'border-white/30 text-orange-100 hover:bg-white/15'
              : 'border-gray-200 text-gray-400 hover:bg-gray-50 hover:text-blue-700'
          }`}
        >
          ↗
        </Link>
      )}
    </span>
  )
}

function Legend({ swatch, children }: { swatch: string; children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className={`inline-block h-2.5 w-2.5 rounded-sm border ${swatch}`} />
      {children}
    </span>
  )
}

function StatCard({
  label,
  value,
  suffix,
  hint,
  tone,
  progress,
}: {
  label: string
  value: string
  suffix?: string
  hint?: string
  tone?: 'ok' | 'warn'
  progress?: number
}) {
  const toneClass = tone === 'warn' ? 'text-amber-600' : tone === 'ok' ? 'text-emerald-600' : 'text-gray-900'
  return (
    <div className="rounded-xl border border-gray-200 bg-white px-3.5 py-2.5">
      <p className="text-[11px] font-semibold uppercase tracking-wide text-gray-500">{label}</p>
      <p className={`mt-0.5 text-xl font-bold ${toneClass}`}>
        {value}
        {suffix && <span className="ml-1 text-[13px] font-medium text-gray-400">{suffix}</span>}
      </p>
      {progress !== undefined && (
        <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-gray-200">
          <span
            className="block h-full rounded-full bg-emerald-500"
            style={{ width: `${Math.round(progress * 100)}%` }}
          />
        </div>
      )}
      {hint && <p className="mt-0.5 text-[11px] text-gray-400">{hint}</p>}
    </div>
  )
}

function EditableCell({
  row,
  def,
  rowIndex,
  state,
  error,
  disabled,
  onCommit,
  onMove,
  touch,
}: {
  row: ExamGuardRow
  def: ClientExamDef
  rowIndex: number
  state: CellState
  error?: string
  disabled: boolean
  onCommit: (row: ExamGuardRow, def: ClientExamDef, raw: string, previous: string) => Promise<boolean>
  onMove: (examKey: string, rowIndex: number, delta: number) => void
  /** Card layout: a finger-sized target instead of a spreadsheet-sized one. */
  touch?: boolean
}) {
  const cell = row.gadc[def.examKey]
  const stored = def.kind === 'score' ? (cell?.score ?? '').toString() : cell?.note ?? ''
  const [value, setValue] = useState(stored)
  const [dirtyKey, setDirtyKey] = useState(stored)

  // The server is the source of truth: when a save lands (or the quarter
  // changes) the stored value moves and the local draft follows it.
  if (stored !== dirtyKey && state !== 'saving') {
    setDirtyKey(stored)
    setValue(stored)
  }

  const passing = def.kind === 'score' ? isPassingScore(cell?.score ?? null, def.passScore) : null
  const tone =
    state === 'error'
      ? 'border-red-400 bg-red-50 text-red-700'
      : passing === true
        ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
        : passing === false
          ? 'border-red-200 bg-red-50 text-red-800'
          : 'border-gray-200 bg-white text-gray-900'

  const title = [
    error,
    cell?.encodedByName && cell.encodedAt
      ? `Encoded by ${cell.encodedByName} · ${formatPhtDateTime(cell.encodedAt, 'monthDay')}`
      : null,
    def.kind === 'score' && cell?.score != null && def.maxScore
      ? `${scorePct(cell.score, def.maxScore)}%`
      : null,
  ]
    .filter(Boolean)
    .join(' — ')

  const commit = async (raw: string) => {
    const ok = await onCommit(row, def, raw, stored)
    if (!ok) return false
    return true
  }

  if (def.kind === 'text') {
    return (
      <textarea
        data-cell={def.examKey}
        data-row={rowIndex}
        data-employee={row.employeeId}
        rows={1}
        disabled={disabled}
        value={value}
        title={title || undefined}
        placeholder={disabled ? '' : '+ add feedback'}
        onChange={(e) => setValue(e.target.value)}
        onBlur={(e) => void commit(e.target.value)}
        onKeyDown={(e) => {
          // Read the live DOM value, not the `value` state: a paste-then-Enter
          // inside one tick would otherwise commit the pre-paste draft.
          const raw = e.currentTarget.value
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault()
            void commit(raw).then((ok) => ok && onMove(def.examKey, rowIndex, 1))
          }
          if (e.key === 'Escape') {
            setValue(stored)
            e.currentTarget.blur()
          }
        }}
        className={`resize-y rounded-md border px-1.5 text-left leading-snug disabled:cursor-not-allowed disabled:bg-gray-50 disabled:text-gray-500 ${
          // 16px on the card: iOS auto-zooms into any input below that.
          touch ? 'min-h-11 w-full py-2 text-base touch-manipulation' : 'w-[150px] py-1 text-[11px]'
        } ${
          state === 'error' ? 'border-red-400 bg-red-50' : 'border-gray-200 bg-white text-gray-600'
        } ${state === 'saving' ? 'opacity-60' : ''}`}
      />
    )
  }

  return (
    <input
      data-cell={def.examKey}
      data-row={rowIndex}
      // `data-row` is a flat index across the visible grid page, so it cannot
      // address a cell in the card list (every card renders as row 0). The
      // employee id is unique in both layouts — it is what "jump to the next
      // blank" targets.
      data-employee={row.employeeId}
      inputMode="numeric"
      disabled={disabled}
      value={value}
      title={title || undefined}
      placeholder={disabled ? '' : '–'}
      aria-label={`${def.label} score for ${row.fullName}`}
      aria-invalid={state === 'error' || undefined}
      onChange={(e) => setValue(e.target.value)}
      onBlur={(e) => void commit(e.target.value)}
      onFocus={(e) => e.currentTarget.select()}
      onKeyDown={(e) => {
        // Live DOM value, not the `value` state — see the textarea above.
        const raw = e.currentTarget.value
        if (e.key === 'Enter') {
          e.preventDefault()
          void commit(raw).then((ok) => ok && onMove(def.examKey, rowIndex, 1))
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault()
          void commit(raw).then((ok) => ok && onMove(def.examKey, rowIndex, e.key === 'ArrowDown' ? 1 : -1))
        } else if (e.key === 'Escape') {
          setValue(stored)
          e.currentTarget.blur()
        }
      }}
      className={`rounded-md border px-1 text-center font-semibold outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-200 disabled:cursor-not-allowed disabled:bg-gray-50 disabled:text-gray-500 ${
        // 16px on the card: iOS auto-zooms into any input below that.
        touch ? 'min-h-11 w-16 py-2 text-base touch-manipulation' : 'w-[52px] py-1 text-[12.5px]'
      } ${tone} ${state === 'saving' ? 'opacity-60' : ''}`}
    />
  )
}

function AppScoreCell({ cell, gapPts }: { cell: AppExamCell | undefined; gapPts: number | null }) {
  if (!cell || cell.state === 'no_app_exam') return <span className="text-gray-300">—</span>

  if (cell.state === 'taken') {
    const tone = cell.passed ? 'text-emerald-700' : 'text-red-700'
    const pctTone = cell.passed ? 'text-emerald-600' : 'text-red-600'
    return (
      <span
        className="inline-flex flex-col leading-tight"
        title={
          cell.attempts > 1
            ? `Best of ${cell.attempts} attempts this quarter`
            : 'Single attempt this quarter'
        }
      >
        <span className={`text-[12.5px] font-bold ${tone}`}>
          {cell.correct}/{cell.total}
        </span>
        <span className={`text-[10.5px] font-semibold ${pctTone}`}>
          {cell.scorePct}% · {fmtDay(cell.submittedAt)}
          {gapPts !== null && gapPts >= GAP_THRESHOLD_PTS && (
            <span className="ml-1 rounded border border-amber-200 bg-amber-50 px-1 py-px text-[10px] font-bold text-amber-700">
              Δ {gapPts}
            </span>
          )}
        </span>
      </span>
    )
  }

  if (cell.state === 'prior') {
    return (
      <span className="font-semibold text-gray-300">
        —
        <small className="block text-[9.5px] font-medium text-gray-400">
          {cell.passed ? 'passed' : 'took'} {quarterShortLabel(cell.periodKey)} · {cell.scorePct}%
        </small>
      </span>
    )
  }

  return (
    <span className="font-semibold text-gray-300">
      —
      <small className="block text-[9.5px] font-medium text-gray-400">
        {cell.state === 'no_account' ? 'no app account' : 'not taken'}
      </small>
    </span>
  )
}
