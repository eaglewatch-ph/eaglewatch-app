// app/dashboard/supervisors-portal/expiring-files/ExpiringFilesView.tsx
'use client'

// Client shell for the 201 Files tab: pill sub-views, search bar, sortable
// columns, rows-per-page pagination, staleness header, empty states,
// roster-chip deep-link highlight.
//
// Search / sort / pagination all run client-side: page.tsx already ships the
// full in-scope row set (the supervisor's detachments), so there is nothing to
// re-fetch. Order of operations per tab is filter → sort → paginate, which is
// what makes "Showing 1–25 of N" reflect the SEARCH result count rather than
// the raw total.

import Link from 'next/link'
import { useEffect, useMemo, useRef, useState, useTransition } from 'react'
import { useSearchParams } from 'next/navigation'
import { useUrlParams } from '@/lib/use-url-params'
import { toast } from 'sonner'
import GuardDocGrid from '@/components/doc201/GuardDocGrid'
import RenewalSubmitDialog, { type RenewalTarget } from '@/components/doc201/RenewalSubmitDialog'
import PromiseDialog, { type PromiseDialogTarget } from '@/components/doc201/PromiseDialog'
import ChaseRouteChips, { CHASE_ROUTE_CHIP_DEFS, type ChaseRouteChipOption } from '@/components/doc201/ChaseRouteChips'
import PaperSelect from '@/components/doc201/PaperSelect'
import { type PaperSize } from '@/lib/doc201/pdf/paper'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { withdrawDoc201Renewal } from './actions'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import {
  DOC201_GRID_KEYS, DOC201_GRID_SHORT_LABELS, type Doc201GridKey,
} from '@/lib/doc201/expiry'
import { CHASE_ROUTE_CUSTOM_KEY, routeKeyForSelection } from '@/lib/doc201/chase-routes'
import { buildChaseListRows, chaseSelectionRows } from '@/lib/doc201/chase-list'
import {
  parseDocSelection, presetDocSelection, sameDocSelection, selectionDocKeys, serializeDocSelection, withDocSelectionParam,
  type Doc201DocSelection,
} from '@/lib/doc201/doc-selection'
import DocSelectControl from '@/components/doc201/DocSelectControl'
import type { Doc201Freshness } from '@/lib/doc201/freshness'
import FreshnessChips from '@/components/doc201/FreshnessChips'
import { gridKeysForRows } from '@/lib/doc201/portal-rows'
import type { CopyStatusRow } from '@/lib/doc201/copy-badges'
import CopyBadgeStrip from '@/components/doc201/CopyBadgeStrip'
import StaffTag from '@/components/doc201/StaffTag'
import type { GuardDocRow, RenewedRow, PendingRow } from '@/lib/doc201/portal-rows'
import { queryTokens, guardHaystack, matchesTokens } from '@/lib/doc201/portal-filter'
import { fileDateLabel } from '@/lib/doc201/pdf/format'
import { dataAsOfText } from '@/lib/doc201/freshness-labels'
import TablePagination, { usePagination } from '@/components/tables/TablePagination'
import { SortLabelButton } from '@/components/tables/SortLabelButton'
import { useTableSort, type SortGetters, type SortState } from '@/components/tables/table-sort'
import { MobileSort, type MobileSortOption } from '@/components/tables/MobileSortSelect'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import {
  DOC201_RENEWAL_SOURCES, DOC201_RENEWAL_SOURCE_CHIP_LABELS, DOC201_RENEWAL_SOURCE_EMPTY_NOUN,
  parseRenewalSource, type Doc201RenewalSource,
} from '@/lib/doc201/renewal-events'

const PAGE_SIZE = 25
// Own key, distinct from RankedSection's `ef-ranked-paper` and ChaseGrid's
// `ef-chase-grid-paper` — the admin detachment grid, the Overview pack, and
// this supervisor portal are different surfaces used by different people, so
// one person's paper choice should not silently change what another sees.
const PAPER_STORAGE_KEY = 'ef-portal-chase-paper'

export type Doc201Tab = 'expired' | 'expiring' | 'renewed' | 'pending'

function fmtDateTime(iso: string): string {
  return new Date(iso).toLocaleDateString('en-PH', {
    year: 'numeric', month: 'short', day: 'numeric', timeZone: 'Asia/Manila',
  })
}

/** Human status text for the Pending tab — also fed into the search haystack
 *  so typing "rejected" narrows to rejected submissions. */
function pendingStatusLabel(status: string): string {
  return status === 'pending' ? 'Awaiting review' : 'Rejected'
}

/** `chipOnly` = the phone card, which shows the chip in its header and carries
 *  the reason / decider down into the label-value rows below (the header's
 *  right-hand column is far too narrow for a sentence). */
function PendingStatus({ row, chipOnly = false }: { row: PendingRow; chipOnly?: boolean }) {
  if (chipOnly) {
    const rejected = row.submission.status !== 'pending'
    return (
      <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap ${
        rejected ? 'bg-red-100 text-red-700' : 'bg-blue-50 text-blue-700'
      }`}>
        {rejected ? 'Rejected' : 'Awaiting review'}
      </span>
    )
  }
  if (row.submission.status === 'pending') {
    return (
      <span className="inline-flex items-center rounded-full bg-blue-50 text-blue-700 text-[11px] font-semibold px-2 py-0.5 whitespace-nowrap">
        Awaiting review
      </span>
    )
  }
  return (
    <span className="flex flex-col gap-0.5 items-end md:items-start">
      <span className="inline-flex items-center rounded-full bg-red-100 text-red-700 text-[11px] font-semibold px-2 py-0.5 w-fit whitespace-nowrap">
        Rejected
      </span>
      {row.submission.rejectedReason && (
        <span className="text-xs text-red-600 text-right md:text-left">{row.submission.rejectedReason}</span>
      )}
      {/* Name the deciding admin: a supervisor who disagrees with a rejection
          needs to know who to talk to, not just what the reason said. */}
      {row.submission.decidedByName && (
        <span className="text-[11px] text-gray-500 text-right md:text-left">
          Rejected by {row.submission.decidedByName}
          {row.submission.decidedAt ? ` · ${fmtDateTime(row.submission.decidedAt)}` : ''}
        </span>
      )}
    </span>
  )
}

function SectionEmpty({ title, body, action }: { title: string; body: string; action?: React.ReactNode }) {
  return (
    <div className="bg-white border border-gray-200 rounded-lg p-6 text-center">
      <h3 className="text-sm font-semibold text-gray-800">{title}</h3>
      <p className="mt-1 text-sm text-gray-500">{body}</p>
      {action && <div className="mt-3">{action}</div>}
    </div>
  )
}

/** Sortable <th> for the two hand-rolled tables below (Renewed / Pending).
 *  The Expired / Expiring grids get theirs from GuardDocGrid. */
function Th({
  sortKey, label, state, onToggle, className = '',
}: {
  sortKey: string
  label: string
  state: SortState
  onToggle: (k: string) => void
  className?: string
}) {
  return (
    <th scope="col" className={`px-3 py-2 font-medium ${className}`}>
      <SortLabelButton sortKey={sortKey} label={label} state={state} onToggle={onToggle} />
    </th>
  )
}

export default function ExpiringFilesView({
  expiredRows,
  expiringRows,
  renewedRows,
  pendingRows,
  pendingKeys,
  copyByCell,
  viewerUserId = null,
  canSubmit,
  freshness,
  today,
  isAdmin,
  initialTab,
  highlightGuardId,
  showDetachment,
  rosterHref,
  chaseListDetachmentId,
}: {
  expiredRows: GuardDocRow[]
  expiringRows: GuardDocRow[]
  renewedRows: RenewedRow[]
  /** Pending + recently-rejected renewal submissions (the reason shows for rejected). */
  pendingRows: PendingRow[]
  /** `${guardId}:${docKey}` keys with a LIVE pending submission — feeds GuardDocGrid's badge. */
  pendingKeys: string[]
  /** `${guardId}:${docKey}` -> hard / soft copy projection rows (both lanes). Empty = no badges. */
  copyByCell?: Record<string, CopyStatusRow[]>
  /** The signed-in user's profiles.id: scopes the Undo of a collected mark to the supervisor who recorded it. */
  viewerUserId?: string | null
  /** Whether this caller (supervisor or admin) may submit/withdraw renewals from this view. */
  canSubmit: boolean
  /** Per-document-type import freshness. `newestImport` is null before the
   *  first committed import. Replaces the old single `lastImport` date, which
   *  claimed the newest import for every type even when that export dropped a
   *  column (see lib/doc201/freshness). */
  freshness: Doc201Freshness
  /** PHT today — passed from the server so the "N days ago" reading can't
   *  disagree with the server-rendered rows (tz rule, invariant #5). */
  today: string
  isAdmin: boolean
  initialTab: Doc201Tab
  highlightGuardId: string | null
  showDetachment: boolean
  rosterHref: string
  /** Single-detachment scope only (page.tsx: `scope.scopeIds.length === 1`) —
   *  the chase-list PDF route is per-detachment, so a combined/multi-site view
   *  has no single correct target and the Print button stays hidden. */
  chaseListDetachmentId: string | null
}) {
  const [tab, setTab] = useState<Doc201Tab>(initialTab)
  const safeRefresh = useSafeRefresh()
  const searchParams = useSearchParams()
  const { readParams, writeParams } = useUrlParams()
  // Seeded from `?q=` so a filtered view is shareable / bookmarkable (the whole
  // row set is already client-side, so the param is purely for the URL — typing
  // filters instantly and the URL catches up on a debounce below).
  const [query, setQuery] = useState(() => searchParams.get('q') ?? '')
  const [renewalTarget, setRenewalTarget] = useState<RenewalTarget | null>(null)
  // "Mark original collected" (R7-2): the dialog defaults to the pending-renewal lane (R9-3); the server decides who may (assigned or covering).
  const [collectTarget, setCollectTarget] = useState<PromiseDialogTarget | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()
  // Destructive confirms use AlertDialog (shadcn convention), not
  // window.confirm — consistent styling, focus-trapped, screen-reader
  // announced, and touch-sized buttons on mobile.
  const [confirming, setConfirming] = useState<{ kind: 'withdraw' | 'replace'; row: PendingRow } | null>(null)
  // Required when pulling a GUARD's own submission (selfSubmitted) — the
  // server rejects a reason-less withdraw of those, and the guard reads the
  // reason verbatim in their notification.
  const [withdrawReason, setWithdrawReason] = useState('')
  // Persisted below — paper is a property of the printer standing in the
  // office, not of a particular print run. Same restore-on-mount /
  // persist-on-change shape as RankedSection.tsx's sort/typeView.
  const [paper, setPaper] = useState<PaperSize>('LETTER')
  const skipFirstPaperPersist = useRef(true)
  useEffect(() => {
    try {
      const rawPaper = localStorage.getItem(PAPER_STORAGE_KEY)
      if (rawPaper === 'LETTER' || rawPaper === 'LEGAL') setPaper(rawPaper)
    } catch {
      /* localStorage unavailable / private mode */
    }
  }, [])
  useEffect(() => {
    if (skipFirstPaperPersist.current) { skipFirstPaperPersist.current = false; return }
    try {
      localStorage.setItem(PAPER_STORAGE_KEY, paper)
    } catch {
      /* quota / private mode */
    }
  }, [paper])

  // Document-type filter, driven by the freshness chips. Seeded from `?doc=`
  // so a "show me only the NBI problems" view is shareable, same as `?q=`.
  const [docFilter, setDocFilter] = useState<Doc201GridKey | null>(() => {
    const raw = searchParams.get('doc')
    return raw && (DOC201_GRID_KEYS as readonly string[]).includes(raw) ? (raw as Doc201GridKey) : null
  })

  // Source chips (Newly Renewed tab only): All · By hand · Import · Renewal over the rows the page already ships.
  // Seeded from `?src=` like `?doc=`; null = all.
  const [srcFilter, setSrcFilter] = useState<Doc201RenewalSource | null>(() => parseRenewalSource(searchParams.get('src')))

  // Chase-route chips + the per-document multi-select (Expired/Expiring tabs only). Same catalogue, same selection value and the same
  // `?types=` param ChaseGrid uses on the admin page (lib/doc201/doc-selection.ts), so a link copied between the two surfaces resolves to
  // the same selection on both. A preset chip replaces the checkbox selection; a hand-picked set lights no chip.
  const routeOptions = CHASE_ROUTE_CHIP_DEFS
  const [initialSelection] = useState<Doc201DocSelection>(() => parseDocSelection(searchParams.get('types')))
  const [selection, setSelection] = useState<Doc201DocSelection>(initialSelection)
  const routeKey = routeKeyForSelection(selection)
  const selectedRoute = useMemo(() => routeOptions.find((o) => o.key === routeKey) ?? null, [routeOptions, routeKey])
  const selectionKeys = selectionDocKeys(selection)
  const selectionParam = serializeDocSelection(selection)
  const isNarrowed = selectionParam != null

  const tokens = useMemo(() => queryTokens(query), [query])
  const searching = tokens.length > 0

  // LESC auto-hide: the 6th column renders only when the full (unpaginated)
  // Expired + Expiring scope has ≥1 lesc cell — the Renewed view has no
  // grid and stays untouched (spec addendum #7-#6).
  // …and the document selection hides the columns the supervisor excluded (a deselected document has no column).
  const docKeys = useMemo(
    () => gridKeysForRows().filter((k) => selection.keys.includes(k)),
    [expiredRows, expiringRows, selection],
  )

  // Document types any row in the current scope actually carries, across all
  // four tabs. Drives which freshness chips are clickable: filtering to a type
  // no in-scope guard has would only ever yield an empty grid, so those chips
  // stay informative-but-inert rather than offering a dead end.
  const selectableDocKeys = useMemo<Doc201GridKey[]>(() => {
    const present = new Set<Doc201GridKey>()
    for (const r of expiredRows) for (const k of docKeys) if (r.cells[k]) present.add(k)
    for (const r of expiringRows) for (const k of docKeys) if (r.cells[k]) present.add(k)
    for (const r of renewedRows) present.add(r.docKey)
    for (const r of pendingRows) present.add(r.submission.docKey)
    return docKeys.filter((k) => present.has(k))
  }, [expiredRows, expiringRows, renewedRows, pendingRows, docKeys])

  // Route chips only apply to the Expired/Expiring guard-row tabs (Renewed and
  // Pending are submission-shaped, not document-shaped — a "walk-in" filter
  // has no meaning there). Counts are computed against the CURRENT tab's row
  // set, not the other tab's, so a chip's number always describes what
  // clicking it will actually show right now.
  const routeChipBaseRows = tab === 'expired' ? expiredRows : expiringRows
  const routeChipOptions = useMemo<ChaseRouteChipOption[]>(
    () => routeOptions.map((o) => ({ ...o, count: buildChaseListRows(routeChipBaseRows, o.keys).length })),
    [routeOptions, routeChipBaseRows],
  )

  // ── Filter ────────────────────────────────────────────────────────────────
  // Each tab searches its own row shape; guard identity fields are common, the
  // rest (document label, rejection reason) are appended per view.
  // Route, doc-type and text search all COMPOSE by intersection rather than
  // one replacing another — a supervisor filtering to "Walk-in" then "NBI"
  // wants guards who are on the walk-in list AND missing/expiring on NBI
  // specifically, not whichever filter was clicked last. Order: route first
  // (via chaseGuardRows/buildChaseListRows — the exact same membership test
  // ChaseGrid uses, so the portal and the admin page can never disagree about
  // who counts as "on the walk-in list"), then the single-doc-type freshness
  // chip, then the text search.
  const filteredGuardRows = useMemo(() => {
    let rows = tab === 'expired' ? expiredRows : expiringRows
    if (selectionKeys) {
      // Counters are recomputed over the selected documents; then keep only what this tab is about (an expired document that was
      // excluded must not leave a guard on the Expired tab with a "0 expired" chip because an included one is merely due soon).
      rows = chaseSelectionRows(rows, buildChaseListRows(rows, selectionKeys))
        .filter((r) => (tab === 'expired' ? r.expiredCount > 0 : r.expiringCount > 0))
    }
    if (docFilter) rows = rows.filter((r) => !!r.cells[docFilter])
    if (!searching) return rows
    return rows.filter((r) =>
      matchesTokens(
        guardHaystack(r.guard, docKeys.filter((k) => r.cells[k]).map((k) => DOC201_GRID_SHORT_LABELS[k])),
        tokens,
      ))
  }, [tab, expiredRows, expiringRows, tokens, searching, docKeys, docFilter, selectionKeys])

  const filteredRenewed = useMemo(() => {
    let rows = renewedRows
    if (docFilter) rows = rows.filter((r) => r.docKey === docFilter)
    if (srcFilter) rows = rows.filter((r) => r.source === srcFilter)
    if (!searching) return rows
    return rows.filter((r) =>
      matchesTokens(guardHaystack(r.guard, [DOC201_GRID_SHORT_LABELS[r.docKey]]), tokens))
  }, [renewedRows, tokens, searching, docFilter, srcFilter])

  const filteredPending = useMemo(() => {
    let rows = pendingRows
    if (docFilter) rows = rows.filter((r) => r.submission.docKey === docFilter)
    if (!searching) return rows
    return rows.filter((r) =>
      matchesTokens(
        guardHaystack(r.guard, [
          DOC201_GRID_SHORT_LABELS[r.submission.docKey],
          pendingStatusLabel(r.submission.status),
          r.submission.rejectedReason,
        ]),
        tokens,
      ))
  }, [pendingRows, tokens, searching, docFilter])

  // ── Sort ──────────────────────────────────────────────────────────────────
  // One sort state per row shape. Expired and Expiring share theirs (same
  // columns); Renewed and Pending keep their own, so switching pills never
  // carries over a sort key that doesn't exist on the new shape.
  const guardGetters = useMemo<SortGetters<GuardDocRow>>(() => {
    const g: SortGetters<GuardDocRow> = {
      guard: (r) => r.guard.fullName,
      code: (r) => r.guard.guardCode ?? '',
      detachment: (r) => r.guard.detachmentName ?? '',
      // Signed daysUntil: ascending puts the most-overdue guard first.
      urgency: (r) => (r.expiredCount > 0 ? r.worstOverdue : r.soonestDue === Infinity ? null : r.soonestDue),
    }
    // Each expiry column sorts by that document's own daysUntil; guards with
    // no record for it have no value and sort last (useTableSort's rule).
    for (const k of docKeys) g[k] = (r) => r.cells[k]?.daysUntil ?? null
    return g
  }, [docKeys])

  const renewedGetters = useMemo<SortGetters<RenewedRow>>(() => ({
    guard: (r) => r.guard.fullName,
    doc: (r) => DOC201_GRID_SHORT_LABELS[r.docKey],
    oldExpiry: (r) => r.oldExpiry ?? '',
    newExpiry: (r) => r.newExpiry ?? '',
    renewedOn: (r) => r.createdAt,
  }), [])

  const pendingGetters = useMemo<SortGetters<PendingRow>>(() => ({
    guard: (r) => r.guard.fullName,
    doc: (r) => DOC201_GRID_SHORT_LABELS[r.submission.docKey],
    proposed: (r) => r.submission.proposedExpiry,
    submitted: (r) => r.submission.submittedAt,
    status: (r) => pendingStatusLabel(r.submission.status),
  }), [])

  const guardSort = useTableSort(filteredGuardRows, guardGetters)
  const renewedSort = useTableSort(filteredRenewed, renewedGetters)
  const pendingSort = useTableSort(filteredPending, pendingGetters)

  // ── Paginate ──────────────────────────────────────────────────────────────
  const activeRows: (GuardDocRow | RenewedRow | PendingRow)[] =
    tab === 'renewed' ? renewedSort.rows
    : tab === 'pending' ? pendingSort.rows
    : guardSort.rows

  // Land on the page containing the highlighted guard (roster-chip link). The
  // deep link always arrives unsorted + unfiltered, so the server's ordering
  // and the default page size are the right basis for the index. Seeded once —
  // recomputing would yank the user back here after they paginate away.
  const [initialPage] = useState(() => {
    if (!highlightGuardId) return 1
    const rows = initialTab === 'expired' ? expiredRows : initialTab === 'expiring' ? expiringRows : []
    const idx = rows.findIndex((r) => r.guard.id === highlightGuardId)
    return idx >= 0 ? Math.floor(idx / PAGE_SIZE) + 1 : 1
  })

  const pagination = usePagination(activeRows, PAGE_SIZE, initialPage)
  const { setPage } = pagination

  // A narrowing search (or a tab switch) must not strand the user on a page
  // that no longer exists. Skipped on mount, which would otherwise clobber the
  // deep link's `initialPage` before the highlighted guard ever renders.
  const mounted = useRef(false)
  useEffect(() => {
    if (!mounted.current) { mounted.current = true; return }
    setPage(1)
  }, [query, tab, docFilter, srcFilter, selectionParam, setPage])

  const pagedGuardRows = pagination.slice as GuardDocRow[]
  const pagedRenewed = pagination.slice as RenewedRow[]
  const pagedPending = pagination.slice as PendingRow[]

  const switchTab = (t: Doc201Tab) => {
    setTab(t)
    // Keep the URL shareable: preserve scope params + the search, swap tab,
    // drop guard.
    writeParams((sp) => {
      sp.set('tab', t)
      sp.delete('guard')
    })
  }

  // Mirror the search into `?q=` on a debounce. `replace` (not `push`, which is
  // `writeParams`'s default) so the Back button leaves the page instead of
  // walking back through keystrokes.
  useEffect(() => {
    if ((readParams().get('q') ?? '') === query) return
    const t = setTimeout(() => {
      writeParams((sp) => {
        if (query) sp.set('q', query)
        else sp.delete('q')
      })
    }, 300)
    return () => clearTimeout(t)
  }, [query, readParams, writeParams])

  // Mirror the document-type filter into `?doc=`. Undebounced — it changes on
  // a click, not a keystroke.
  useEffect(() => {
    if ((readParams().get('doc') ?? '') === (docFilter ?? '')) return
    writeParams((sp) => {
      if (docFilter) sp.set('doc', docFilter)
      else sp.delete('doc')
    })
  }, [docFilter, readParams, writeParams])

  // Mirror the source chip into `?src=` (same shape as `?doc=` above).
  useEffect(() => {
    if ((readParams().get('src') ?? '') === (srcFilter ?? '')) return
    writeParams((sp) => {
      if (srcFilter) sp.set('src', srcFilter)
      else sp.delete('src')
    })
  }, [srcFilter, readParams, writeParams])

  // Mirror the document selection into `?types=`. Undebounced, mirroring ChaseGrid's
  // own `?types=` effect exactly — including the "skip if unchanged" guard so
  // an in-flight write from a sibling control (search's debounced `?q=`,
  // `?doc=` above) is never clobbered. Shallow, like ChaseGrid: page.tsx does not read `types`.
  useEffect(() => {
    const nextParam = selectionParam ?? ''
    if ((readParams().get('types') ?? '') === nextParam) return
    writeParams((sp) => {
      if (selectionParam) sp.set('types', selectionParam)
      else sp.delete('types')
    }, { shallow: true })
  }, [selectionParam, readParams, writeParams])

  // Pill counts stay the UNFILTERED totals — they are the scope's headline
  // numbers, and shrinking every pill to its match count would make the tab
  // bar useless for deciding where to look next. The "N of M match" caption
  // next to the search box carries the filtered count instead.
  const pills: { key: Doc201Tab; label: string; count: number; tone: string; activeTone: string }[] = [
    { key: 'expiring', label: 'Expiring (30 days)', count: expiringRows.length, tone: 'text-amber-700', activeTone: 'bg-amber-600 text-white border-amber-600' },
    { key: 'expired', label: 'Expired', count: expiredRows.length, tone: 'text-red-700', activeTone: 'bg-red-600 text-white border-red-600' },
    { key: 'renewed', label: 'Newly Renewed', count: renewedRows.length, tone: 'text-emerald-700', activeTone: 'bg-emerald-600 text-white border-emerald-600' },
    { key: 'pending', label: 'Pending verification', count: pendingRows.length, tone: 'text-blue-700', activeTone: 'bg-blue-600 text-white border-blue-600' },
  ]

  // Licences is a separate server-read list (its own page state), so this pill NAVIGATES (not a client tab switch) and drops this view's
  // own filters, which mean nothing there.
  const openLicences = () => {
    writeParams((sp) => {
      sp.set('tab', 'licences')
      for (const k of ['guard', 'q', 'doc', 'src', 'types', 'page']) sp.delete(k)
    })
  }

  const totalForTab =
    tab === 'expired' ? expiredRows.length
    : tab === 'expiring' ? expiringRows.length
    : tab === 'pending' ? pendingRows.length
    : renewedRows.length

  function runConfirmedAction() {
    if (!confirming) return
    const { kind, row } = confirming
    const reason = withdrawReason.trim() || undefined
    setConfirming(null)
    setWithdrawReason('')
    setBusyId(row.submission.id)
    // withdrawDoc201Renewal no longer revalidatePath()s: this handler is the one repaint.
    //  success -> x1; returned { error } -> x1 only for a stale-list conflict (submission gone / already
    //  decided: nothing written, but the rows on screen are wrong); a REJECTED call may follow a committed
    //  withdraw (lost response) -> message + breadcrumb + one probed refresh (a refresh of an unreachable server would hard-reload the page, h34),
    //  and the replace dialog is NOT opened.
    startTransition(async () => {
      let repaint = false
      try {
        const res = await withdrawDoc201Renewal(row.submission.id, reason)
        // The action returned (ok or a returned error): the server answered, so a connection-lost toast / armed retry is stale (h34).
        const owed = noteServerReached()
        if ('error' in res) {
          toast.error(res.error)
          // A stale-list conflict repaints (probed, in the finally); any other returned error revalidated nothing: run the owed recovery refresh.
          repaint = res.stale === true
          if (!repaint && owed) await safeRefresh()
          return
        }
        if (kind === 'withdraw') toast.success('Submission withdrawn.')
        else {
          setRenewalTarget({
            guardId: row.guard.id,
            guardName: row.guard.fullName,
            docKey: row.submission.docKey,
            currentExpiry: row.submission.oldExpiry,
          })
        }
        await safeRefresh({ startTransition }) // awaited: the row stays locked (busyId) until the refreshed rows land
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'doc201:renewal-withdraw')
        toast.error(actionFailureText(e, `${kind === 'withdraw' ? 'Withdraw' : 'Replace'} failed — check your connection and try again. The submission may already be withdrawn.`))
        // The withdraw may have committed with only the response lost: re-read once, probed, inside the transition so the row stays locked until it is decided.
        if (!isSignedOutRejection(e)) await safeRefresh()
      } finally {
        if (repaint) await safeRefresh({ startTransition }) // a returned stale-list conflict (the action answered): the rows on screen are wrong
        setBusyId(null)
      }
    })
  }

  // Names the import THIS view's data actually came from. With a doc-type
  // filter active that's the filtered type's own as-of date, which is the
  // whole point of the per-type signal — under a filtered-to-APE empty grid,
  // "last import Aug 12" would be the wrong answer if the Aug 12 export
  // dropped APE.
  const emptyBody = (() => {
    if (!freshness.newestData) {
      return 'No 201 list has been imported yet — data appears after the first admin import.'
    }
    const t = docFilter ? freshness.types.find((x) => x.key === docFilter) : null
    if (t) {
      return t.dataAsOf
        ? `Populated from the 201 list import. ${t.label} dates are as of ${fileDateLabel(t.dataAsOf)}.`
        : `No imported 201 list has ever carried the ${t.label} column.`
    }
    return `Populated from the 201 list import. ${dataAsOfText(freshness.newestData)}.`
  })()

  const noMatches = (
    <SectionEmpty
      title="No matches"
      body={`Nothing in this view matches “${query.trim()}”. Search covers guard name, guard code${showDetachment ? ', detachment' : ''} and document.`}
      action={
        <button
          type="button"
          onClick={() => setQuery('')}
          className={`text-sm text-blue-700 hover:underline font-medium ${TAP_MD}`}
        >
          Clear search
        </button>
      }
    />
  )

  // A source chip that narrows Newly Renewed to zero (no search typed): name the empty source, not an empty query.
  const noSourceMatches = (
    <SectionEmpty
      title="No matches"
      body={`No ${srcFilter ? DOC201_RENEWAL_SOURCE_EMPTY_NOUN[srcFilter] : 'renewals'} in the last 30 days.`}
      action={
        <button
          type="button"
          onClick={() => setSrcFilter(null)}
          className={`text-sm text-blue-700 hover:underline font-medium ${TAP_MD}`}
        >
          Show all sources
        </button>
      }
    />
  )

  // A route chip that narrows the guard-row tabs to zero is a DIFFERENT story
  // than "no search match" — it means the route is genuinely clean, not that a
  // query typo missed everyone. Wording lifted verbatim from ChaseGrid.tsx's
  // `emptyMessage` so the admin page and this portal tab read identically for
  // the same selection. Only reachable when not `searching` — a query on top
  // of an empty route keeps the ordinary "No matches" copy (see render below).
  const selectionName = routeKey === CHASE_ROUTE_CUSTOM_KEY || !selectedRoute ? 'the selected documents' : selectedRoute.label.toLowerCase()
  const noRouteMatches = (
    <SectionEmpty
      title="Nothing to chase"
      body={
        routeKey === 'all'
          ? 'Nothing to chase — every guard here is current on every document.'
          : `Nothing to chase on ${selectionName} — every guard here is current on ${
              selection.keys.length === 1 ? 'this document' : 'these documents'
            }.`
      }
      action={
        <button
          type="button"
          onClick={() => setSelection(presetDocSelection(null))}
          className={`text-sm text-blue-700 hover:underline font-medium ${TAP_MD}`}
        >
          Show all documents
        </button>
      }
    />
  )

  // Same href the roster's Print 201 Report button builds, plus the selected
  // route's `?types=` when one is active — the printed sheet and the on-screen
  // grid share buildChaseListRows, so they can never describe different
  // populations of guards.
  const chaseListHref = chaseListDetachmentId
    ? `${withDocSelectionParam(`/dashboard/supervisors-portal/expiring-files/chase-list/pdf?det=${chaseListDetachmentId}`, selection)}${paper === 'LEGAL' ? '&paper=legal' : ''}`
    : null
  // The checklist of paper originals still to bring (same detachment, same paper size, same document selection as the chase list).
  const bringOriginalsHref = chaseListDetachmentId
    ? `${withDocSelectionParam(`/dashboard/supervisors-portal/expiring-files/bring-originals/pdf?det=${chaseListDetachmentId}`, selection)}${paper === 'LEGAL' ? '&paper=legal' : ''}`
    : null
  // The Excel twin of the chase list: same detachment, same document selection (paper size does not apply to a workbook).
  const chaseListXlsxHref = chaseListDetachmentId
    ? withDocSelectionParam(`/dashboard/supervisors-portal/expiring-files/chase-list/xlsx?det=${chaseListDetachmentId}`, selection)
    : null
  const chaseListTitle = routeKey === 'all'
    ? 'Printable chase list — every route'
    : `Printable chase list — ${selectionName} only`

  const mobileSortOptions: MobileSortOption[] =
    tab === 'renewed'
      ? [
          { key: 'guard', label: 'Guard', kind: 'text' },
          { key: 'doc', label: 'Document', kind: 'text' },
          { key: 'newExpiry', label: 'New expiry', kind: 'date' },
          { key: 'renewedOn', label: 'Renewed on', kind: 'date' },
        ]
      : tab === 'pending'
        ? [
            { key: 'guard', label: 'Guard', kind: 'text' },
            { key: 'doc', label: 'Document', kind: 'text' },
            { key: 'proposed', label: 'Proposed expiry', kind: 'date' },
            { key: 'submitted', label: 'Submitted', kind: 'date' },
            { key: 'status', label: 'Status', kind: 'text' },
          ]
        : [
            { key: 'urgency', label: tab === 'expired' ? 'Most overdue' : 'Due soonest', kind: 'number' },
            { key: 'guard', label: 'Guard', kind: 'text' },
            { key: 'code', label: 'Guard code', kind: 'text' },
            ...(showDetachment ? [{ key: 'detachment', label: 'Detachment', kind: 'text' as const }] : []),
            ...docKeys.map((k) => ({ key: k as string, label: DOC201_GRID_SHORT_LABELS[k], kind: 'number' as const })),
          ]

  const activeSortState =
    tab === 'renewed' ? renewedSort.state : tab === 'pending' ? pendingSort.state : guardSort.state
  const activeSetSort =
    tab === 'renewed' ? renewedSort.setSort : tab === 'pending' ? pendingSort.setSort : guardSort.setSort

  return (
    <div className="p-4 md:p-6 space-y-4 max-w-6xl mx-auto">
      {/* Header: title + per-type freshness + roster shortcut */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h1 className="text-lg font-semibold text-gray-900">201 Files</h1>
          <div className="mt-0.5">
            <FreshnessChips
              freshness={freshness}
              today={today}
              selected={docFilter}
              onSelect={setDocFilter}
              selectableKeys={selectableDocKeys}
            />
          </div>
        </div>
        <Link href={rosterHref} className={`inline-flex items-center text-sm text-blue-700 hover:underline whitespace-nowrap ${TAP_MD}`}>
          ← Roster
        </Link>
      </div>

      {/* Pills */}
      <div role="tablist" aria-label="201 file views" className="flex gap-2 overflow-x-auto pb-0.5">
        {pills.map((p) => (
          <button
            key={p.key}
            type="button"
            role="tab"
            aria-selected={tab === p.key}
            onClick={() => switchTab(p.key)}
            className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full border text-sm font-medium whitespace-nowrap transition-colors ${TAP_MD} ${
              tab === p.key ? p.activeTone : `bg-white border-gray-300 ${p.tone} hover:bg-gray-50`
            }`}
          >
            {p.label}
            <span className={`min-w-[20px] text-center rounded-full px-1.5 py-px text-[11px] font-semibold tabular-nums ${
              tab === p.key ? 'bg-white/25' : 'bg-gray-100 text-gray-600'
            }`}>
              {p.count}
            </span>
          </button>
        ))}
        <button
          type="button"
          role="tab"
          aria-selected={false}
          onClick={openLicences}
          className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full border text-sm font-medium whitespace-nowrap transition-colors bg-white border-gray-300 text-indigo-700 hover:bg-gray-50 ${TAP_MD}`}
        >
          Licences
        </button>
      </div>

      {/* Route chips — Expired/Expiring only. Renewed and Pending are
          submission-shaped rows, not document-shaped, so a chase-route filter
          has no meaning there. */}
      {(tab === 'expired' || tab === 'expiring') && (
        <div className="flex flex-wrap items-center gap-2">
          <ChaseRouteChips
            options={routeChipOptions}
            selected={routeKey}
            onSelect={(key) => {
              const def = routeOptions.find((o) => o.key === key)
              if (def) setSelection(presetDocSelection(def.keys))
            }}
          />
          <DocSelectControl
            selection={selection}
            onChange={setSelection}
            onReset={() => setSelection(initialSelection)}
            resetDisabled={sameDocSelection(selection, initialSelection)}
          />
        </div>
      )}

      {/* Source chips — Newly Renewed only (the other tabs carry no source). aria-pressed buttons in the style of the
          admin Renewed section's window toggle. */}
      {tab === 'renewed' && renewedRows.length > 0 && (
        <div role="group" aria-label="Filter renewals by source" className="flex w-fit items-center rounded-md border border-gray-300 p-0.5 text-xs">
          {[null, ...DOC201_RENEWAL_SOURCES].map((src) => (
            <button
              key={src ?? 'all'}
              type="button"
              onClick={() => setSrcFilter(src)}
              aria-pressed={srcFilter === src}
              className={`rounded px-2.5 py-1 font-medium transition-colors ${TAP_MD} ${
                srcFilter === src ? 'bg-emerald-600 text-white' : 'text-gray-600 hover:bg-gray-100'
              }`}
            >
              {src ? DOC201_RENEWAL_SOURCE_CHIP_LABELS[src] : 'All'}
            </button>
          ))}
        </div>
      )}

      {/* Search + mobile sort. The input is 44px tall on touch and grows a
          clear (×) affordance once typed into. */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-[200px]">
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={showDetachment ? 'Search guard, code, detachment or document…' : 'Search guard, code or document…'}
            aria-label="Search 201 files"
            // `type="search"` for the mobile keyboard's Search key, but WebKit's
            // built-in clear glyph is suppressed — the × below is ours, and two
            // of them side by side reads as a bug.
            className="w-full min-h-[44px] md:min-h-[38px] rounded-md border border-gray-300 bg-white pl-3 pr-10 py-2 text-base md:text-sm text-gray-900 placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-blue-400 [&::-webkit-search-cancel-button]:appearance-none"
          />
          {query !== '' && (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label="Clear search"
              className={`absolute right-1 top-1/2 -translate-y-1/2 inline-flex h-9 w-9 items-center justify-center rounded-full text-lg leading-none text-gray-400 hover:bg-gray-100 hover:text-gray-700 ${TAP_ICON_MD}`}
            >
              ×
            </button>
          )}
        </div>
        <MobileSort options={mobileSortOptions} state={activeSortState} setSort={activeSetSort} />
        {/* Per-detachment only (page.tsx: scope.scopeIds.length === 1) — the PDF
            route takes one ?det=, so a combined multi-site view has no single
            correct target. Carries the active route chip's ?types= the same
            way ChaseGrid's Download-PDF anchor does, so the printed sheet and
            the on-screen grid always describe the same population. */}
        {chaseListHref && (tab === 'expired' || tab === 'expiring') && (
          <>
            <PaperSelect id="portal-chase-paper" value={paper} onChange={setPaper} />
            <a
              href={chaseListHref}
              target="_blank"
              rel="noopener noreferrer"
              title={chaseListTitle}
              className="inline-flex min-h-[44px] md:min-h-0 items-center rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 whitespace-nowrap"
            >
              Print chase list
            </a>
            {chaseListXlsxHref && (
              <a
                href={chaseListXlsxHref}
                download
                title="Excel chase list for this detachment"
                className="inline-flex min-h-[44px] md:min-h-0 items-center rounded-md border border-blue-600 px-4 py-2 text-sm font-medium text-blue-700 hover:bg-blue-50 whitespace-nowrap"
              >
                Download Excel
              </a>
            )}
            {bringOriginalsHref && (
              <a
                href={bringOriginalsHref}
                target="_blank"
                rel="noopener noreferrer"
                title="Printable checklist of the paper originals HR is still waiting for"
                className="inline-flex min-h-[44px] md:min-h-0 items-center rounded-md border border-blue-600 px-4 py-2 text-sm font-medium text-blue-700 hover:bg-blue-50 whitespace-nowrap"
              >
                Hard copies to bring
              </a>
            )}
          </>
        )}
        {(searching || (tab === 'renewed' && srcFilter) || ((tab === 'expired' || tab === 'expiring') && isNarrowed)) && (
          <span className="text-xs text-gray-500 tabular-nums whitespace-nowrap" aria-live="polite">
            {activeRows.length} of {totalForTab} match
          </span>
        )}
      </div>

      {/* Body */}
      {tab === 'renewed' ? (
        renewedRows.length === 0 ? (
          <SectionEmpty
            title="No renewals in the last 30 days"
            body={`Renewals appear here when an import moves a document's expiry forward, an admin verifies a submitted renewal, or HR edits an expired document's expiry date forward by hand. ${emptyBody}`}
          />
        ) : pagedRenewed.length === 0 ? (searching || !srcFilter ? noMatches : noSourceMatches) : (
          <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-[11px] uppercase tracking-wide text-gray-500 border-b border-gray-200">
                    <Th sortKey="guard" label="Guard" state={renewedSort.state} onToggle={renewedSort.toggle} />
                    <Th sortKey="doc" label="Document" state={renewedSort.state} onToggle={renewedSort.toggle} />
                    <Th sortKey="oldExpiry" label="Old expiry" state={renewedSort.state} onToggle={renewedSort.toggle} className="whitespace-nowrap" />
                    <Th sortKey="newExpiry" label="New expiry" state={renewedSort.state} onToggle={renewedSort.toggle} className="whitespace-nowrap" />
                    <Th sortKey="renewedOn" label="Renewed on" state={renewedSort.state} onToggle={renewedSort.toggle} className="whitespace-nowrap" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {pagedRenewed.map((r, i) => (
                    <tr key={`${r.guard.id}-${r.docKey}-${i}`}>
                      <td className="px-3 py-2.5">
                        <span className="flex flex-col leading-tight">
                          <span className="flex items-center gap-1.5">
                            <span className="font-medium text-gray-900">{r.guard.fullName}</span>
                            <StaffTag employeeType={r.guard.employeeType} />
                          </span>
                          <span className="text-[11px] text-gray-500">
                            {r.guard.guardCode ?? '—'}{showDetachment && r.guard.detachmentName ? ` · ${r.guard.detachmentName}` : ''}
                          </span>
                        </span>
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap">{DOC201_GRID_SHORT_LABELS[r.docKey]}</td>
                      <td className="px-3 py-2.5 whitespace-nowrap text-gray-500 tabular-nums">{r.oldExpiry ? fileDateLabel(r.oldExpiry) : '—'}</td>
                      <td className="px-3 py-2.5 whitespace-nowrap text-emerald-700 font-medium tabular-nums">
                        {r.newExpiry ? fileDateLabel(r.newExpiry) : '—'}
                        {r.source === 'renewal' && (
                          <span className="ml-1.5 text-[10px] uppercase tracking-wide text-blue-600">via renewal</span>
                        )}
                        {r.source === 'hand' && (
                          <span className="ml-1.5 text-[10px] uppercase tracking-wide text-amber-700">by hand</span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 whitespace-nowrap text-gray-500 tabular-nums">
                        {fileDateLabel(r.renewedOn)}
                        <CopyBadgeStrip rows={copyByCell?.[`${r.guard.id}:${r.docKey}`]} today={today} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )
      ) : tab === 'pending' ? (
        pendingRows.length === 0 ? (
          <SectionEmpty
            title="Nothing awaiting review"
            body="Renewal scans submitted from this portal show up here until an admin approves or rejects them."
          />
        ) : pagedPending.length === 0 ? noMatches : (
          <>
            {/* Desktop table */}
            <div className="hidden md:block bg-white border border-gray-200 rounded-lg overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-[11px] uppercase tracking-wide text-gray-500 border-b border-gray-200">
                      <Th sortKey="guard" label="Guard" state={pendingSort.state} onToggle={pendingSort.toggle} />
                      <Th sortKey="doc" label="Document" state={pendingSort.state} onToggle={pendingSort.toggle} />
                      <Th sortKey="proposed" label="Old → proposed expiry" state={pendingSort.state} onToggle={pendingSort.toggle} className="whitespace-nowrap" />
                      <Th sortKey="submitted" label="Submitted" state={pendingSort.state} onToggle={pendingSort.toggle} className="whitespace-nowrap" />
                      <Th sortKey="status" label="Status" state={pendingSort.state} onToggle={pendingSort.toggle} className="whitespace-nowrap" />
                      {canSubmit && <th scope="col" className="px-3 py-2 font-medium whitespace-nowrap">Actions</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {pagedPending.map((r) => {
                      const isBusy = isPending && busyId === r.submission.id
                      return (
                        <tr key={r.submission.id}>
                          <td className="px-3 py-2.5">
                            <span className="flex flex-col leading-tight">
                              <span className="flex items-center gap-1.5">
                                <span className="font-medium text-gray-900">{r.guard.fullName}</span>
                                <StaffTag employeeType={r.guard.employeeType} />
                                {r.submission.selfSubmitted && (
                                  <span className="inline-flex items-center rounded-full px-1.5 py-0.5 text-[10px] font-semibold bg-sky-50 text-sky-700 whitespace-nowrap">Self-submitted</span>
                                )}
                              </span>
                              <span className="text-[11px] text-gray-500">
                                {r.guard.guardCode ?? '—'}{showDetachment && r.guard.detachmentName ? ` · ${r.guard.detachmentName}` : ''}
                              </span>
                            </span>
                          </td>
                          <td className="px-3 py-2.5 whitespace-nowrap">{DOC201_GRID_SHORT_LABELS[r.submission.docKey]}</td>
                          <td className="px-3 py-2.5 whitespace-nowrap tabular-nums">
                            <span className="text-gray-500">{r.submission.oldExpiry ? fileDateLabel(r.submission.oldExpiry) : '—'}</span>
                            {' → '}
                            <span className="text-blue-700 font-medium">{fileDateLabel(r.submission.proposedExpiry)}</span>
                          </td>
                          <td className="px-3 py-2.5 whitespace-nowrap text-gray-500 tabular-nums">{fmtDateTime(r.submission.submittedAt)}</td>
                          <td className="px-3 py-2.5 whitespace-nowrap">
                            <PendingStatus row={r} />
                            <CopyBadgeStrip rows={copyByCell?.[`${r.guard.id}:${r.submission.docKey}`]} today={today} />
                          </td>
                          {canSubmit && (
                            <td className="px-3 py-2.5 whitespace-nowrap">
                              {r.submission.status === 'pending' && (
                                <span className="flex items-center gap-3">
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => setCollectTarget({
                                      employeeId: r.guard.id, docKey: r.submission.docKey,
                                      docLabel: DOC201_GRID_SHORT_LABELS[r.submission.docKey], guardName: r.guard.fullName,
                                    })}
                                    className={`text-[12px] text-blue-700 hover:underline font-medium disabled:opacity-50 ${TAP_MD}`}
                                  >
                                    Original collected
                                  </button>
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => setConfirming({ kind: 'replace', row: r })}
                                    className={`text-[12px] text-blue-700 hover:underline font-medium disabled:opacity-50 ${TAP_MD}`}
                                  >
                                    Replace scan
                                  </button>
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => setConfirming({ kind: 'withdraw', row: r })}
                                    className={`text-[12px] text-red-600 hover:underline font-medium disabled:opacity-50 ${TAP_MD}`}
                                  >
                                    {isBusy ? 'Working…' : 'Withdraw'}
                                  </button>
                                </span>
                              )}
                            </td>
                          )}
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Mobile cards — 44px touch targets, no horizontal scroll */}
            <div className="md:hidden space-y-2">
              {pagedPending.map((r) => {
                const isBusy = isPending && busyId === r.submission.id
                return (
                  <div key={r.submission.id} className="bg-white border border-gray-200 rounded-lg p-3 space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <span className="flex flex-col leading-tight min-w-0">
                        <span className="flex items-center gap-1.5 min-w-0">
                          <span className="font-medium text-gray-900 truncate">{r.guard.fullName}</span>
                          <StaffTag employeeType={r.guard.employeeType} />
                          {r.submission.selfSubmitted && (
                            <span className="inline-flex items-center shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold bg-sky-50 text-sky-700 whitespace-nowrap">Self-submitted</span>
                          )}
                        </span>
                        <span className="text-[11px] text-gray-500 truncate">
                          {r.guard.guardCode ?? '—'}{showDetachment && r.guard.detachmentName ? ` · ${r.guard.detachmentName}` : ''}
                        </span>
                      </span>
                      <PendingStatus row={r} chipOnly />
                      <CopyBadgeStrip rows={copyByCell?.[`${r.guard.id}:${r.submission.docKey}`]} today={today} />
                    </div>
                    {/* Same label-left / value-right rows as the Expired and
                        Expiring cards, so the four sub-views read as one
                        surface on a phone instead of three layouts. */}
                    <div className="divide-y divide-gray-100 border-t border-gray-100 text-sm">
                      <div className="flex min-h-[40px] items-center justify-between gap-3 py-1">
                        <span className="shrink-0 text-[11px] font-semibold uppercase tracking-wide text-gray-500">Document</span>
                        <span className="font-medium text-gray-900">{DOC201_GRID_SHORT_LABELS[r.submission.docKey]}</span>
                      </div>
                      <div className="flex min-h-[40px] items-center justify-between gap-3 py-1">
                        <span className="shrink-0 text-[11px] font-semibold uppercase tracking-wide text-gray-500">Expiry</span>
                        <span className="tabular-nums text-right">
                          <span className="text-gray-500">{r.submission.oldExpiry ? fileDateLabel(r.submission.oldExpiry) : '—'}</span>
                          {' → '}
                          <span className="font-medium text-blue-700">{fileDateLabel(r.submission.proposedExpiry)}</span>
                        </span>
                      </div>
                      <div className="flex min-h-[40px] items-center justify-between gap-3 py-1">
                        <span className="shrink-0 text-[11px] font-semibold uppercase tracking-wide text-gray-500">Submitted</span>
                        <span className="tabular-nums text-gray-600">{fmtDateTime(r.submission.submittedAt)}</span>
                      </div>
                      {r.submission.rejectedReason && (
                        <div className="flex items-start justify-between gap-3 py-1.5">
                          <span className="shrink-0 text-[11px] font-semibold uppercase tracking-wide text-gray-500">Reason</span>
                          <span className="text-right text-xs text-red-600">{r.submission.rejectedReason}</span>
                        </div>
                      )}
                      {r.submission.decidedByName && (
                        <div className="flex min-h-[40px] items-center justify-between gap-3 py-1">
                          <span className="shrink-0 text-[11px] font-semibold uppercase tracking-wide text-gray-500">Rejected by</span>
                          <span className="text-right text-xs text-gray-600">
                            {r.submission.decidedByName}
                            {r.submission.decidedAt ? ` · ${fmtDateTime(r.submission.decidedAt)}` : ''}
                          </span>
                        </div>
                      )}
                    </div>
                    {canSubmit && r.submission.status === 'pending' && (
                      <div className="flex items-center gap-2 pt-1">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => setConfirming({ kind: 'replace', row: r })}
                          className="flex-1 min-h-[44px] rounded-md border border-gray-300 text-sm font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-50"
                        >
                          Replace scan
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => setConfirming({ kind: 'withdraw', row: r })}
                          className="flex-1 min-h-[44px] rounded-md border border-red-200 text-sm font-medium text-red-600 hover:bg-red-50 disabled:opacity-50"
                        >
                          {isBusy ? 'Working…' : 'Withdraw'}
                        </button>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </>
        )
      ) : totalForTab === 0 ? (
        <SectionEmpty
          title={tab === 'expired' ? 'No expired documents' : 'Nothing expiring in the next 30 days'}
          body={emptyBody}
        />
      ) : pagedGuardRows.length === 0 ? (
        // A route chip that empties the list is a clean bill of health, not a
        // failed search — only fall back to it when there is no text query,
        // so a query on top of an empty route still reads as "No matches".
        !searching && isNarrowed ? noRouteMatches : noMatches
      ) : (
        // No mobile chrome here: GuardDocGrid's phone layout is ALREADY a list
        // of bordered cards, so the old `border rounded-lg p-2` wrapper drew a
        // second box around them — a visible box-in-a-box on every card.
        <div>
          <GuardDocGrid
            rows={pagedGuardRows}
            emphasis={tab === 'expired' ? 'expired' : 'expiring'}
            isAdmin={isAdmin}
            highlightGuardId={highlightGuardId}
            showDetachment={showDetachment}
            docKeys={docKeys}
            pendingKeys={pendingKeys}
            copy={copyByCell && Object.keys(copyByCell).length > 0 ? {
              byCell: copyByCell, today, viewerUserId,
              onMarkCollected: canSubmit ? (guardId, docKey) => {
                const row = [...expiredRows, ...expiringRows].find((r) => r.guard.id === guardId)
                setCollectTarget({ employeeId: guardId, docKey, docLabel: DOC201_GRID_SHORT_LABELS[docKey as Doc201GridKey], guardName: row?.guard.fullName ?? '' })
              } : undefined,
            } : undefined}
            sortState={guardSort.state}
            onToggleSort={guardSort.toggle}
            onSubmitRenewal={canSubmit ? (guardId, docKey) => {
              const row = [...expiredRows, ...expiringRows].find((r) => r.guard.id === guardId)
              setRenewalTarget({
                guardId,
                guardName: row?.guard.fullName ?? '',
                docKey,
                currentExpiry: row?.cells[docKey]?.expiry ?? null,
              })
            } : undefined}
          />
        </div>
      )}

      {canSubmit && <PromiseDialog target={collectTarget} mode="collected" onClose={() => setCollectTarget(null)} />}
      {canSubmit && <RenewalSubmitDialog target={renewalTarget} onClose={() => setRenewalTarget(null)} hardCopy={{ audience: 'supervisor', today }} />}

      {/* Withdraw / replace confirmation (AlertDialog — destructive) */}
      <AlertDialog open={!!confirming} onOpenChange={(o) => { if (!o) { setConfirming(null); setWithdrawReason('') } }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirming?.kind === 'replace' ? 'Replace this submission?' : 'Withdraw this submission?'}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirming?.kind === 'replace'
                ? "The current submission is withdrawn immediately, and its scan is deleted within about 3 days — if you cancel the next step, the guard returns to the Expired list and you'll need to submit a brand-new renewal."
                : 'The submission is withdrawn right away and its scan is deleted within about 3 days. The guard returns to the Expired list.'}
              {confirming?.row.submission.selfSubmitted &&
                ' This was submitted by the guard themself — they are notified with your reason, so they can fix it and resubmit.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {confirming?.row.submission.selfSubmitted && (
            <div className="space-y-1.5">
              <label htmlFor="withdraw-reason" className="text-sm font-medium text-gray-700">
                Reason (required — the guard reads this)
              </label>
              <textarea
                id="withdraw-reason" rows={2}
                value={withdrawReason} onChange={(e) => setWithdrawReason(e.target.value)}
                placeholder="e.g. Wrong document under this card — please resubmit the NBI clearance."
                className={`w-full rounded-md border border-gray-300 px-3 py-2 text-base sm:text-sm ${TAP_MD}`}
              />
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel className={TAP_MD}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className={`bg-red-600 hover:bg-red-700 text-white ${TAP_MD}`}
              disabled={!!confirming?.row.submission.selfSubmitted && !withdrawReason.trim()}
              onClick={runConfirmedAction}
            >
              {confirming?.kind === 'replace' ? 'Withdraw & replace' : 'Withdraw'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <TablePagination {...pagination} />
    </div>
  )
}
