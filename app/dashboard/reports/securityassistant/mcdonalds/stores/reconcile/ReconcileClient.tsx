'use client'

import { useEffect, useMemo, useRef, useState, useTransition } from 'react'
import { useUrlParams } from '@/lib/use-url-params'
import {
  linkDetachmentToStore, undoLink, unlinkStorePair, classifyDetachment, changeClassification, bulkConfirmHighConfidence, editRovingStore,
} from './actions'
import {
  CLASSIFICATION_LABELS,
  compareReconRows, type ReconRow, type LinkedRow, type ClassifiedRow, type ReportBuckets, type ReconCounts, type StoreLite, type ReconClassification,
} from './types'
import { EAGLEWATCH_AGENCY } from '@/lib/mcdo-stores/constants'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { maybeDoneText, loadFailedText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { coverageTone, isActiveDetachmentStatus, UNAVAILABLE_COVERAGE, type GuardCoverage } from '@/lib/mcdo-stores/coverage'
import {
  filterQueueRows, filterLinkedRows, filterClassifiedRows, filterStores, sortLinkedRows, summarize, isBulkConfirmable,
  statusPill, linkedFlag, STATUS_FILTER_LABELS, GUARDS_FILTER_LABELS, LINKED_FLAG_LABELS,
  type ConfBand, type StatusFilter, type GuardsFilter, type FlagFilter,
} from '@/lib/mcdo-stores/reconcile-view'
import { buildReconcileCsv } from '@/lib/mcdo-stores/reconcile-csv'
import ReconRowCard from './ReconRowCard'
import { LinkedRowCard, ClassifiedRowCard, UnlinkedStoreCard } from './ReconcileLists'
import { guardsText } from './ReconcileBits'
import SummaryTiles, { type Tile } from './SummaryTiles'
import ReconcilePager, { RECON_DEFAULT_PER_PAGE } from './ReconcilePager'
import ReconcileMapPanel from './ReconcileMapPanel'
import type { MapPoint } from './map-types'

type Props = {
  initialRows: ReconRow[]
  linkedRows: LinkedRow[]
  unlinkedStores: StoreLite[]
  closedStores: StoreLite[]
  /** Every open store (linked or not): the roving list editor's search. Optional so a page with no roving posts need not ship it. */
  openStores?: StoreLite[]
  report: ReportBuckets
  counts: ReconCounts
  /** False when this render skipped the guard reads (a server-action response): the rows carry placeholder coverage.
   *  Optional, defaulting to true: only the page ever passes false. */
  coverageLoaded?: boolean
  canEdit: boolean
  /** The request's PHT date (server clock), used for the export's file name. */
  today: string
  /** The server instant (ISO) the guard figures were read at: "on shift now (as of …)" and the export. */
  asOf: string
  /** The viewer can open the detachment admin page (links on problem rows). */
  canOpenAdmin: boolean
  /** The viewer can open the Held page (SA or admin; a supervisor cannot): the roving card's held count is a link only then. */
  canOpenHeld?: boolean
  // The held-UIR count read failed: rows carry no counts and the "Has held UIRs" filter is off.
  heldFailed?: boolean
}

type Tab = 'queue' | 'linked' | 'classified' | 'stores'

const TAB_LABELS: Record<Tab, string> = {
  queue: 'To reconcile',
  linked: 'Linked',
  classified: 'Intentionally unlinked',
  stores: 'Eaglewatch stores unlinked',
}

const EMPTY_TEXT: Record<Tab, string> = {
  queue: 'Nothing left to reconcile in this view. 🎉',
  linked: 'No linked stores match this view.',
  classified: 'No intentionally unlinked detachments match this view.',
  stores: 'No unlinked Eaglewatch stores match this view.',
}

const DEFAULT_STATUS: Record<Tab, StatusFilter> = { queue: 'active', linked: 'all', classified: 'active', stores: 'active' }

const selectCls = 'h-9 rounded-md border border-gray-300 px-2 text-sm'

// Guard figures by detachment id. The queue, linked and classified lists together hold every detachment once.
function coverageSnapshotOf(rows: ReconRow[], linked: LinkedRow[], classified: ClassifiedRow[]): Map<string, GuardCoverage> {
  const m = new Map<string, GuardCoverage>()
  for (const r of [...rows, ...linked, ...classified]) m.set(r.detachment.id, r.coverage)
  return m
}

export default function ReconcileClient({
  initialRows, linkedRows: initialLinked, unlinkedStores, closedStores, openStores = [], report, counts: liveCounts, coverageLoaded = true, canEdit, today, asOf: liveAsOf, canOpenAdmin, canOpenHeld = false, heldFailed: liveHeldFailed = false,
}: Props) {
  // ?held=1 (the admin held list links here) is read by this client only, so it is written shallow (h22).
  const { readParams, writeParams } = useUrlParams()
  const safeRefresh = useSafeRefresh()
  const [rows, setRows] = useState<ReconRow[]>(initialRows)
  // heldFailed describes the heldCount values on `rows`, so it is a snapshot with them: seeded from props and replaced only
  // where the resync effect replaces the rows (like counts/asOf below). Read live, a healthy revalidation would enable the
  // held filter over rows that carry no counts.
  const [heldFailed, setHeldFailed] = useState(liveHeldFailed)
  const heldOnly = !heldFailed && readParams().get('held') === '1'
  const [linkedList, setLinkedList] = useState<LinkedRow[]>(initialLinked)
  const [classifiedList, setClassifiedList] = useState<ClassifiedRow[]>(report.classified)
  const [ourStores, setOurStores] = useState<StoreLite[]>(report.storesOursUnlinked)
  const [tab, setTab] = useState<Tab>('queue')
  const [q, setQ] = useState('')
  const [conf, setConf] = useState<ConfBand>('')
  // The Status filter is kept per tab. Linked opens on every status: a pair whose detachment is terminated but whose
  // store is still open is a problem row that must show in the default view; the other tabs open on Active.
  const [statusByTab, setStatusByTab] = useState<Record<Tab, StatusFilter>>(DEFAULT_STATUS)
  const [guards, setGuards] = useState<GuardsFilter>('')
  const [flag, setFlag] = useState<FlagFilter>('')
  // The Classified tab's class filter: only the franchise tile sets it; every other tile and Clear filters empty it.
  const [classFilter, setClassFilter] = useState<ReconClassification | ''>('')
  const [showMap, setShowMap] = useState(false)
  const [activeIdx, setActiveIdx] = useState(0)
  const [page, setPage] = useState(1)
  const [perPage, setPerPage] = useState(RECON_DEFAULT_PER_PAGE)
  const [pending, startTransition] = useTransition()
  const [toast, setToast] = useState<{ msg: string; undo?: () => void; sticky?: true } | null>(null)
  const [resolvedCount, setResolvedCount] = useState(0)
  // counts and asOf are a snapshot with the lists they describe: they are seeded from props and replaced only together
  // with the lists (the resync effect), never on every revalidation. The live props move on each action's revalidate,
  // so reading them directly would stamp stale guard figures with a newer time and count a fresh link twice (the fresh
  // activeLinked already includes it, resolvedCount adds it again).
  const [counts, setCounts] = useState<ReconCounts>(liveCounts)
  const [asOf, setAsOf] = useState(liveAsOf)
  // Bulk-confirm dialog: the pairs are captured at click time (the count in the
  // title is the array sent to the action) and kept in their own state, with
  // `open` driven separately so the copy does not blank during the close animation.
  const [bulkPairs, setBulkPairs] = useState<{ detachmentId: string; storeId: string }[]>([])
  const [bulkOpen, setBulkOpen] = useState(false)
  // Unlink dialog: same shape - the pair is captured at click time, `open` driven separately.
  const [unlinkTarget, setUnlinkTarget] = useState<LinkedRow | null>(null)
  const [unlinkOpen, setUnlinkOpen] = useState(false)
  // Class-change dialog (#2525): leaving roving drops the post's whole hand-built store list, so a roving card WITH stores asks first. Same shape: the card and the
  // target class are captured at click time, `open` driven separately.
  const [classTarget, setClassTarget] = useState<{ row: ClassifiedRow; to: ReconClassification | null } | null>(null)
  const [classOpen, setClassOpen] = useState(false)
  // Set when the next fresh props must replace the local lists: a bulk-confirm call REJECTED (it may have
  // committed), or an unlink succeeded (the detachment now belongs in the queue, which needs the server's
  // candidate ranking). The lists are local state seeded from props, so router.refresh() / a revalidating
  // action alone repaints nothing; the next fresh props are adopted instead (see the effect below). Not set
  // on a normal link/classify success, so a normal action response never overwrites local rows.
  const resyncOnFreshProps = useRef(false)
  // The guard figures of the last FULL render (one that read coverage), by detachment id. A server-action response
  // render skips the guard reads (h21: it re-renders the page behind revalidatePath), so the lists adopted from one
  // take their figures from here. It is a ref of full loads, not derived from the local lists: an unlinked
  // detachment's figures sat in linkedList, which is filtered before the resync effect runs. Replaced only together
  // with the lists and asOf it describes (the resync effect), seeded on mount.
  const coverageSnapshot = useRef<Map<string, GuardCoverage> | null>(null)
  const mountChecked = useRef(false)
  // Mounted without coverage: the full props the mount refresh brings must replace the lists. Its own ref, cleared only
  // when props arrive WITH coverage, so an effect replay (Strict Mode) or the effects' declaration order cannot
  // consume it on the coverage-less mount props.
  const awaitingInitialCoverage = useRef(!coverageLoaded)

  // Linked pairs needing action sort first; the sort is stable for the rest (by name).
  const linkedSorted = useMemo(() => sortLinkedRows(linkedList), [linkedList])
  // The queue under every filter but "Has held UIRs": its held rows are the count on that button, so pressing it shows exactly that many.
  const queueBeforeHeld = useMemo(() => filterQueueRows(rows, { q, conf, status: statusByTab.queue, guards }), [rows, q, conf, statusByTab.queue, guards])
  const heldRowCount = useMemo(() => queueBeforeHeld.filter((r) => (r.heldCount ?? 0) > 0).length, [queueBeforeHeld])
  const filteredQueue = useMemo(() => (heldOnly ? queueBeforeHeld.filter((r) => (r.heldCount ?? 0) > 0) : queueBeforeHeld), [queueBeforeHeld, heldOnly])
  const filteredLinked = useMemo(() => filterLinkedRows(linkedSorted, { q, status: statusByTab.linked, guards, flag }), [linkedSorted, q, statusByTab.linked, guards, flag])
  const filteredClassified = useMemo(() => filterClassifiedRows(classifiedList, { q, status: statusByTab.classified, guards, classification: classFilter }), [classifiedList, q, statusByTab.classified, guards, classFilter])
  const filteredStores = useMemo(() => filterStores(ourStores, q), [ourStores, q])

  // A tab whose list is empty is hidden (the two side lists); fall back to the queue if it empties under us.
  const visibleTabs: Tab[] = ['queue', 'linked', ...(classifiedList.length > 0 ? ['classified' as const] : []), ...(ourStores.length > 0 ? ['stores' as const] : [])]
  const activeTab: Tab = visibleTabs.includes(tab) ? tab : 'queue'

  const total = activeTab === 'queue' ? filteredQueue.length
    : activeTab === 'linked' ? filteredLinked.length
      : activeTab === 'classified' ? filteredClassified.length : filteredStores.length
  const pageCount = Math.max(1, Math.ceil(total / perPage))
  const start = (page - 1) * perPage
  const pageRows = useMemo(() => filteredQueue.slice(start, start + perPage), [filteredQueue, start, perPage])
  const pageLinked = filteredLinked.slice(start, start + perPage)
  const pageClassified = filteredClassified.slice(start, start + perPage)
  const pageStores = filteredStores.slice(start, start + perPage)

  // Keep the keyboard cursor valid: a search/filter/tab change reshuffles the list,
  // so reset to the first page + top row - otherwise the highlighted row and the
  // one Enter confirms can drift apart.
  useEffect(() => { setActiveIdx(0); setPage(1) }, [activeTab, q, conf, statusByTab, guards, flag, classFilter, perPage, heldOnly])

  // As rows resolve (confirm/classify drops them) the list shrinks: clamp the
  // page so we never strand on an empty page past the end, and keep `activeIdx`
  // within the current page slice.
  useEffect(() => { if (page > pageCount) setPage(pageCount) }, [page, pageCount])
  useEffect(() => { setActiveIdx((i) => Math.min(i, Math.max(0, pageRows.length - 1))) }, [pageRows.length])

  // Adopt the server's lists + counts + read time once the refresh lands (see resyncOnFreshProps). A committed batch
  // then leaves the queue; an uncommitted one stays; if the refresh never lands the rows are left as they were
  // (the last confirmed state). `resolvedCount` restarts at 0 because the fresh `counts` already include
  // whatever the server changed.
  useEffect(() => {
    const recoveringMount = awaitingInitialCoverage.current && coverageLoaded
    if (!resyncOnFreshProps.current && !recoveringMount) return
    resyncOnFreshProps.current = false
    if (coverageLoaded) {
      awaitingInitialCoverage.current = false
      coverageSnapshot.current = coverageSnapshotOf(initialRows, initialLinked, report.classified)
      setRows(initialRows)
      setHeldFailed(liveHeldFailed)
      setLinkedList(initialLinked)
      setClassifiedList(report.classified)
      setAsOf(liveAsOf)
    } else {
      // No guard figures came with these props: keep the snapshot's (never 0 posted; a detachment the snapshot does
      // not know reads "Guards unavailable") and keep asOf, which must match the figures shown.
      const snap = coverageSnapshot.current
      const fill = <T extends { detachment: { id: string }; coverage: GuardCoverage }>(list: T[]): T[] =>
        list.map((r) => ({ ...r, coverage: snap?.get(r.detachment.id) ?? UNAVAILABLE_COVERAGE }))
      setRows(fill(initialRows))
      setHeldFailed(liveHeldFailed)
      setLinkedList(fill(initialLinked))
      setClassifiedList(fill(report.classified))
    }
    setOurStores(report.storesOursUnlinked)
    setCounts(liveCounts)
    setResolvedCount(0)
  }, [initialRows, initialLinked, report, liveCounts, liveAsOf, coverageLoaded, liveHeldFailed])

  // Mount only: seed the snapshot from the first full props. Props that arrive without coverage (no snapshot to fall
  // back on) get one silent safe refresh for a full render, adopted by the resync effect above (awaitingInitialCoverage). Never paired with an
  // action (h21); the ref keeps it to one call under StrictMode's double effect.
  useEffect(() => {
    if (mountChecked.current) return
    mountChecked.current = true
    if (coverageLoaded) {
      coverageSnapshot.current = coverageSnapshotOf(initialRows, initialLinked, report.classified)
    } else {
      void safeRefresh({ silent: true }) // background: the user did nothing, so no offline toast (h34)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount only
  }, [])

  // Auto-dismiss informational toasts (classify / bulk). Toasts that carry an
  // Undo stay until acted on or dismissed, so the action stays reversible; a `sticky` one (a link kept but unchecked) stays until dismissed too.
  useEffect(() => {
    if (!toast || toast.undo || toast.sticky) return
    const t = setTimeout(() => setToast(null), 5000)
    return () => clearTimeout(t)
  }, [toast])

  // Bulk confirm acts on the rows in the current view (all pages), and never on a closed top candidate.
  const highPairs = useMemo(
    () => filteredQueue.filter(isBulkConfirmable)
      .map((r) => ({ detachmentId: r.detachment.id, storeId: r.candidates[0].store.id })),
    [filteredQueue],
  )

  // Only active detachments count toward "active linked".
  const activeDelta = (r: ReconRow | LinkedRow, by: number) => (isActiveDetachmentStatus(r.detachment.status) ? by : 0)

  function toLinkedRow(row: ReconRow, store: StoreLite, saName: string | null): LinkedRow {
    return {
      detachment: row.detachment,
      store: { ...store, agency: EAGLEWATCH_AGENCY, closed_at: store.closed_at ?? null },
      saName: saName ?? row.saName,
      coverage: row.coverage,
    }
  }

  // Takes the row out of the queue. Does NOT touch the "active linked" figure: only a link / unlink moves it
  // (classifying a detachment as roving / non-store leaves it unlinked).
  function dropRow(row: ReconRow) {
    setRows((all) => all.filter((r) => r.detachment.id !== row.detachment.id))
  }

  // Re-insert a previously-dropped row, restoring the loader's most-confident-first
  // order. Used by Undo so a reverted link reappears in the queue (the client owns
  // `rows`, so router.refresh() alone wouldn't bring it back).
  function restoreRow(row: ReconRow) {
    setRows((all) => [row, ...all].sort(compareReconRows))
  }

  function confirmLink(row: ReconRow, store: StoreLite) {
    if (!canEdit) return
    startTransition(async () => {
      const res = await linkDetachmentToStore({ detachmentId: row.detachment.id, storeId: store.id, expectUnclassified: true })
      if ('error' in res) {
        // The link is committed but its closing-date recheck could not finish: the rows are client-owned, so adopt the revalidated props (the
        // action already revalidated this page; no extra refresh) and keep the notice until dismissed.
        if ('linkKept' in res && res.linkKept) { resyncOnFreshProps.current = true; setToast({ msg: res.error, sticky: true }) } else setToast({ msg: res.error })
        return
      }
      dropRow(row)
      setResolvedCount((n) => n + activeDelta(row, 1))
      setLinkedList((l) => [...l.filter((x) => x.detachment.id !== row.detachment.id), toLinkedRow(row, store, res.data.saName)])
      setOurStores((s) => s.filter((x) => x.id !== store.id))
      setToast({
        msg: `Linked ${row.detachment.name} → ${store.store_name}`,
        undo: () => startTransition(async () => {
          // Pair-bound: undoes exactly the link made above, and refuses if another editor changed it since.
          const ures = await undoLink({ detachmentId: row.detachment.id, storeId: store.id })
          if ('error' in ures) { setToast({ msg: ures.error }); return }
          setLinkedList((l) => l.filter((x) => x.detachment.id !== row.detachment.id))
          setResolvedCount((n) => n - activeDelta(row, 1))
          restoreRow(row)
          setToast(null)
        }),
      })
    })
  }

  function classify(row: ReconRow, classification: ReconClassification) {
    if (!canEdit) return
    startTransition(async () => {
      const res = await classifyDetachment({ detachmentId: row.detachment.id, classification })
      if ('error' in res) { setToast({ msg: res.error }); return }
      dropRow(row)
      setClassifiedList((l) => [...l, { detachment: row.detachment, classification, note: null, coverage: row.coverage, ...(classification === 'roving' ? { rovingStores: [] } : {}) }])
      setToast({ msg: `Marked ${row.detachment.name} as ${CLASSIFICATION_LABELS[classification]}` })
    })
  }

  // Add or remove one store of a roving post's list. The card's list is local state, so a confirmed edit is painted from the result (h22), not
  // from a revalidation. A rejected call may still have saved: show the fixed sentence and adopt the page's fresh props once.
  function editRoving(row: ClassifiedRow, store: StoreLite, add: boolean) {
    if (!canEdit) return
    startTransition(async () => {
      try {
        const res = await editRovingStore({ detachmentId: row.detachment.id, storeId: store.id, add })
        const owed = noteServerReached() // a returned error revalidates nothing: run a refresh owed from an earlier rejection
        if ('error' in res) { if (owed) void safeRefresh(); setToast({ msg: res.error }); return }
        setClassifiedList((l) => l.map((x) => {
          if (x.detachment.id !== row.detachment.id || x.classification !== 'roving') return x
          const cur = x.rovingStores ?? []
          const next = add
            ? (cur.some((c) => c.id === store.id) ? cur : [...cur, store])
            : cur.filter((c) => c.id !== store.id)
          return { ...x, rovingStores: next }
        }))
        setToast({ msg: add ? `Added ${store.store_name} to ${row.detachment.name}` : `Removed ${store.store_name} from ${row.detachment.name}` })
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'mcdo-reconcile:edit-roving-store')
        setToast({ msg: actionFailureText(e, maybeDoneText('Saving the store list', 'saved')) })
        resyncOnFreshProps.current = true
        if (!isSignedOutRejection(e)) void safeRefresh()
      }
    })
  }

  // Change a classified post's class, or send it back to the queue (to = null). The action is a compare-and-set against the class the
  // card showed, so a card another operator already changed is refused. A returned post needs the server's candidate ranking to
  // re-enter the queue: its card leaves here and the next fresh props are adopted (as after an unlink).
  function changeClass(row: ClassifiedRow, to: ReconClassification | null) {
    if (!canEdit) return
    // Only a roving post that still lists stores loses something no undo brings back (the recon trigger deletes the list): ask first. Any other card is as before.
    if (row.classification === 'roving' && (row.rovingStores?.length ?? 0) > 0) {
      setClassTarget({ row, to })
      setClassOpen(true)
      return
    }
    runChangeClass(row, to)
  }

  function runConfirmedChangeClass() {
    const target = classTarget
    if (!target) { setClassOpen(false); return }
    runChangeClass(target.row, target.to, () => setClassOpen(false))
  }

  function runChangeClass(row: ClassifiedRow, to: ReconClassification | null, onSettled?: () => void) {
    startTransition(async () => {
      try {
        // A roving card sends the list it showed: the server refuses to drop a list that changed since (another admin added a store), whatever this card cached.
        const res = await changeClassification({
          detachmentId: row.detachment.id, expected: row.classification, to,
          ...(row.classification === 'roving' ? { seenStoreIds: (row.rovingStores ?? []).map((s) => s.id) } : {}),
        })
        const owed = noteServerReached() // a returned error revalidates nothing: run a refresh owed from an earlier rejection
        if ('error' in res) {
          // A changed list means the card is out of date: re-read the page and adopt its props, like the failure path below.
          const listChanged = 'listChanged' in res && res.listChanged === true
          if (listChanged) resyncOnFreshProps.current = true
          if (owed || listChanged) void safeRefresh()
          setToast({ msg: res.error })
          return
        }
        if (to === null) {
          setClassifiedList((l) => l.filter((x) => x.detachment.id !== row.detachment.id))
          resyncOnFreshProps.current = true
          setToast({ msg: `Returned ${row.detachment.name} to the queue` })
          return
        }
        // Entering roving starts with an empty list and leaving it drops the list (the database does both with the class change).
        setClassifiedList((l) => l.map((x) => (x.detachment.id === row.detachment.id ? { ...x, classification: to, rovingStores: to === 'roving' ? [] : undefined, rovingPickHeld: undefined } : x)))
        setToast({ msg: `Marked ${row.detachment.name} as ${CLASSIFICATION_LABELS[to]}` })
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'mcdo-reconcile:change-classification')
        // The call rejected, so the change may already be saved (a production-redacted throw reads the same): show the fixed sentence
        // and re-read the page once, adopting its props so the card shows what the database holds.
        setToast({ msg: actionFailureText(e, maybeDoneText('Changing the class', 'changed')) })
        resyncOnFreshProps.current = true
        if (!isSignedOutRejection(e)) void safeRefresh()
      } finally {
        onSettled?.()
      }
    })
  }

  function bulkConfirm() {
    if (!canEdit || highPairs.length === 0) return
    setBulkPairs(highPairs)
    setBulkOpen(true)
  }

  function runBulkConfirm() {
    const pairs = bulkPairs
    startTransition(async () => {
      try {
        const res = await bulkConfirmHighConfidence({ pairs, expectUnclassified: true })
        // The server answered: a returned error revalidates nothing, so a refresh owed from an earlier rejection runs now.
        const owed = noteServerReached()
        if ('error' in res) { if (owed) void safeRefresh(); setToast({ msg: res.error }); return }
        // Drop only the rows the server really linked (it caps a batch, and
        // skips pairs that stopped being high-confidence).
        const linkedIds = new Set(res.data.linkedPairs.map((p) => p.detachmentId))
        const done = rows.filter((r) => linkedIds.has(r.detachment.id))
        setRows((all) => all.filter((r) => !linkedIds.has(r.detachment.id)))
        setLinkedList((l) => [...l, ...done.flatMap((r) => {
          const storeId = res.data.linkedPairs.find((p) => p.detachmentId === r.detachment.id)?.storeId
          const store = r.candidates.find((c) => c.store.id === storeId)?.store
          return store ? [toLinkedRow(r, store, null)] : []
        })])
        setResolvedCount((n) => n + done.reduce((sum, r) => sum + activeDelta(r, 1), 0))
        // A linked store that was in 'Eaglewatch stores unlinked' leaves that list too (skipped stores stay).
        const linkedStoreIds = new Set(res.data.linkedPairs.map((p) => p.storeId))
        setOurStores((all) => all.filter((x) => !linkedStoreIds.has(x.id)))
        const total = pairs.length
        const notLinked = total - res.data.linked
        setToast({
          msg: notLinked <= 0
            ? `Linked ${total} store${total === 1 ? '' : 's'}`
            : res.data.linked === 0
              ? `Nothing linked — ${notLinked} skipped`
              : `Linked ${res.data.linked} of ${total} — ${notLinked} skipped`,
        })
      } catch (e) {
        // Signed out mid-call: the router is already navigating to /login.
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'mcdo-reconcile:bulk-confirm')
        // The call rejected, so some or all of the links may already exist (a production-redacted throw reads
        // the same: it can come after the write). Show the fixed sentence and re-read the queue once.
        setToast({ msg: actionFailureText(e, maybeDoneText('Linking', 'linked')) })
        resyncOnFreshProps.current = true
        if (!isSignedOutRejection(e)) void safeRefresh()
      } finally {
        setBulkOpen(false)
      }
    })
  }

  function requestUnlink(row: LinkedRow) {
    if (!canEdit) return
    setUnlinkTarget(row)
    setUnlinkOpen(true)
  }

  function runUnlink() {
    const row = unlinkTarget
    if (!row) { setUnlinkOpen(false); return }
    startTransition(async () => {
      try {
        // Pair-bound: the exact detachment + store the dialog showed, captured at click time. The server refuses
        // (with its own wording, shown as-is) when that store is no longer linked to that detachment.
        const res = await unlinkStorePair({ detachmentId: row.detachment.id, storeId: row.store.id })
        const owed = noteServerReached() // a returned error revalidates nothing: run a refresh owed from an earlier rejection
        if ('error' in res) { if (owed) void safeRefresh(); setToast({ msg: res.error }); return }
        setLinkedList((l) => l.filter((x) => x.detachment.id !== row.detachment.id))
        setResolvedCount((n) => n - activeDelta(row, 1))
        // The detachment now needs a decision again: its candidates come from the server's ranking, so adopt
        // the next fresh props (the action revalidated this page) for the queue.
        resyncOnFreshProps.current = true
        setToast({ msg: `Unlinked ${row.detachment.name} from ${row.store.store_name}. It is back in the To reconcile list.` })
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'mcdo-reconcile:unlink')
        setToast({ msg: actionFailureText(e, maybeDoneText('Unlinking', 'unlinked')) })
        resyncOnFreshProps.current = true
        if (!isSignedOutRejection(e)) void safeRefresh()
      } finally {
        setUnlinkOpen(false)
      }
    })
  }

  // Keyboard flow (To reconcile tab): Enter = confirm active row's top candidate; j/k move within
  // the page and roll across page boundaries at the edges.
  function onKeyDown(e: React.KeyboardEvent) {
    // React portal events bubble through the React tree: keys pressed inside the
    // confirm dialog (a portal child of this region) must not drive the queue.
    if (!e.currentTarget.contains(e.target as Node)) return
    if (activeTab !== 'queue') return
    // The shortcuts belong to the queue list only: typing in a search box / select, Enter on a focused button
    // or link (it activates that control), contenteditable, and anything inside a dialog / listbox / menu
    // must not move the cursor or confirm a row.
    const target = e.target as HTMLElement
    const tag = target.tagName
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'BUTTON' || tag === 'A') return
    if (target.isContentEditable || target.closest('[contenteditable=""], [contenteditable="true"]')) return
    if (target.closest('[role="dialog"], [role="alertdialog"], [role="listbox"], [role="menu"]')) return
    if (filteredQueue.length === 0) return
    if (e.key === 'j') {
      e.preventDefault()
      if (activeIdx < pageRows.length - 1) setActiveIdx(activeIdx + 1)
      else if (page < pageCount) { setPage(page + 1); setActiveIdx(0) }
    } else if (e.key === 'k') {
      e.preventDefault()
      if (activeIdx > 0) setActiveIdx(activeIdx - 1)
      else if (page > 1) { setPage(page - 1); setActiveIdx(perPage - 1) }
    } else if (e.key === 'Enter') {
      const row = pageRows[Math.min(activeIdx, pageRows.length - 1)]
      const top = row?.candidates[0]
      // A closed store is never confirmed from the keyboard; it needs its own click.
      if (row && top && top.band !== 'low' && !top.store.closed_at) { confirmLink(row, top.store); e.preventDefault() }
    }
  }

  // ── Summary tiles ─────────────────────────────────────────────────────────
  const linkedNow = counts.activeLinked + resolvedCount
  const tally = useMemo(
    () => summarize(rows, linkedList, classifiedList, ourStores),
    [rows, linkedList, classifiedList, ourStores],
  )

  // The guard read failed for this page load: every guard-derived figure is unknown, never zero.
  const guardsUnavailable = useMemo(
    () => [...rows, ...linkedList, ...classifiedList].some((r) => r.coverage.unavailable),
    [rows, linkedList, classifiedList],
  )

  const status = statusByTab[activeTab]
  const setStatusFor = (t: Tab, s: StatusFilter) => setStatusByTab((all) => ({ ...all, [t]: s }))

  function openView(v: { tab: Tab; status?: StatusFilter; guards?: GuardsFilter; flag?: FlagFilter; conf?: ConfBand; classification?: ReconClassification }) {
    setTab(v.tab); setQ(''); setStatusFor(v.tab, v.status ?? 'all'); setGuards(v.guards ?? ''); setFlag(v.flag ?? ''); setConf(v.conf ?? ''); setClassFilter(v.classification ?? '')
    // A tile opens a fresh view: drop the URL-backed held filter too (same shallow write clearFilters uses).
    if (heldOnly) writeParams((sp) => { sp.delete('held') }, { shallow: true })
  }

  const tiles: Tile[] = [
    {
      key: 'linked', tone: 'green', zero: false, onClick: () => openView({ tab: 'linked', status: 'active' }),
      value: <><span>{linkedNow}</span><span className="text-sm font-normal"> / {counts.activeTotal}</span></>,
      label: 'active linked',
    },
    { key: 'gaps', tone: 'amber', zero: tally.gaps === 0, value: tally.gaps, label: 'Gaps: active, no store', onClick: () => openView({ tab: 'queue', status: 'active' }) },
    { key: 'intentional', tone: 'gray', zero: tally.intentional === 0, value: tally.intentional, label: 'Intentionally unlinked', onClick: () => openView({ tab: 'classified' }) },
    { key: 'franchise', tone: 'gray', zero: tally.franchise === 0, value: tally.franchise, label: 'Franchise posts', onClick: () => openView({ tab: 'classified', classification: 'franchise' }) },
    { key: 'stores', tone: 'blue', zero: tally.storesUnlinked === 0, value: tally.storesUnlinked, label: 'Eaglewatch stores unlinked', onClick: () => openView({ tab: 'stores' }) },
    { key: 'closed', tone: 'red', zero: tally.closedStillActive === 0, value: tally.closedStillActive, label: 'Closed store, detachment still active', onClick: () => openView({ tab: 'linked', status: 'active', flag: 'closed_active' }) },
    {
      key: 'termguards', tone: 'red', zero: guardsUnavailable || tally.terminatedWithGuards === 0,
      value: guardsUnavailable ? 'unavailable' : tally.terminatedWithGuards, label: 'Terminated, guards still posted',
      onClick: () => {
        const hasIn = (t: Tab) => t === 'queue'
          ? rows.some((r) => !isActiveDetachmentStatus(r.detachment.status) && r.coverage.posted > 0)
          : t === 'linked'
            ? linkedList.some((r) => !isActiveDetachmentStatus(r.detachment.status) && r.coverage.posted > 0)
            : classifiedList.some((r) => !isActiveDetachmentStatus(r.detachment.status) && r.coverage.posted > 0)
        const target: Tab = hasIn('queue') ? 'queue' : hasIn('linked') ? 'linked' : 'classified'
        openView({ tab: target, status: 'terminated', guards: 'posted' })
      },
    },
  ]

  const filtersActive = q !== '' || conf !== '' || status !== DEFAULT_STATUS[activeTab] || guards !== '' || flag !== '' || (activeTab === 'classified' && classFilter !== '') || (activeTab === 'queue' && heldOnly)
  function clearFilters() {
    setQ(''); setConf(''); setStatusFor(activeTab, DEFAULT_STATUS[activeTab]); setGuards(''); setFlag(''); setClassFilter('')
    if (activeTab === 'queue' && heldOnly) writeParams((sp) => { sp.delete('held') }, { shallow: true })
  }

  // ── Map + export ──────────────────────────────────────────────────────────
  const mapPoints = useMemo<MapPoint[]>(() => {
    const pt = (
      d: { id: string; name: string; status: string; latitude: number | null; longitude: number | null },
      c: ReconRow['coverage'], note: string | null,
    ): MapPoint[] => (d.latitude == null || d.longitude == null ? [] : [{
      id: d.id, name: d.name, latitude: d.latitude, longitude: d.longitude,
      statusLabel: statusPill(d.status).label, guards: guardsText(d.status, c), tone: coverageTone(c), note,
    }])
    if (activeTab === 'queue') return filteredQueue.flatMap((r) => pt(r.detachment, r.coverage, 'No store linked'))
    if (activeTab === 'linked') return filteredLinked.flatMap((r) => pt(r.detachment, r.coverage, `Store: ${r.store.store_name}${r.store.closed_at ? ' (not in ROG chart)' : ''}`))
    if (activeTab === 'classified') return filteredClassified.flatMap((r) => pt(r.detachment, r.coverage, CLASSIFICATION_LABELS[r.classification]))
    return []
  }, [activeTab, filteredQueue, filteredLinked, filteredClassified])

  function exportCsv() {
    const csv = buildReconcileCsv(rows, linkedList, classifiedList, ourStores, asOf)
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `mcdo-reconcile-report-${today}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  const showStatusGuards = activeTab !== 'stores'

  return (
    <div className="px-4 md:px-6 py-4" onKeyDown={onKeyDown} tabIndex={0} role="region" aria-label="Reconciliation queue">
      <SummaryTiles tiles={tiles} />

      {/* Tabs */}
      <div role="tablist" aria-label="Reconcile lists" className="mb-3 flex flex-wrap gap-1 border-b border-gray-200">
        {visibleTabs.map((t) => {
          const n = t === 'queue' ? filteredQueue.length : t === 'linked' ? filteredLinked.length : t === 'classified' ? filteredClassified.length : filteredStores.length
          return (
            <button key={t} type="button" role="tab" aria-selected={activeTab === t} onClick={() => setTab(t)}
              className={`-mb-px rounded-t-md border px-3 py-1.5 text-sm font-medium ${activeTab === t ? 'border-gray-200 border-b-white bg-white text-blue-700' : 'border-transparent text-gray-600 hover:text-gray-900'}`}>
              {`${TAB_LABELS[t]} (${n})`}
            </button>
          )
        })}
      </div>

      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-2 mb-4">
        <input
          value={q} onChange={(e) => setQ(e.target.value)}
          placeholder={activeTab === 'linked' ? 'Search detachment or store…' : activeTab === 'stores' ? 'Search store…' : 'Search detachment…'}
          aria-label="Search detachments"
          className="h-9 w-56 rounded-md border border-gray-300 px-3 text-sm"
        />
        {activeTab === 'queue' && (
          <select value={conf} onChange={(e) => setConf(e.target.value as ConfBand)}
            aria-label="Filter by match confidence" className={selectCls}>
            <option value="">All confidence</option>
            <option value="high">High only</option>
            <option value="medium">Medium only</option>
            <option value="manual">Needs manual</option>
          </select>
        )}
        {showStatusGuards && (
          <>
            <select value={status} onChange={(e) => setStatusFor(activeTab, e.target.value as StatusFilter)}
              aria-label="Filter by status" className={selectCls}>
              {(Object.keys(STATUS_FILTER_LABELS) as StatusFilter[]).map((s) => <option key={s} value={s}>{STATUS_FILTER_LABELS[s]}</option>)}
            </select>
            <select value={guards} onChange={(e) => setGuards(e.target.value as GuardsFilter)}
              aria-label="Filter by guards" className={selectCls}>
              <option value="">All guard coverage</option>
              {(Object.keys(GUARDS_FILTER_LABELS) as Exclude<GuardsFilter, ''>[]).map((g) => <option key={g} value={g}>{GUARDS_FILTER_LABELS[g]}</option>)}
            </select>
          </>
        )}
        {activeTab === 'queue' && (
          <button
            type="button"
            disabled={heldFailed}
            onClick={() => writeParams((sp) => { if (heldOnly) sp.delete('held'); else sp.set('held', '1') }, { shallow: true })}
            aria-pressed={heldOnly}
            className={`h-9 rounded-md border px-3 text-sm font-medium disabled:opacity-40 ${
              heldOnly ? 'border-amber-600 bg-amber-50 text-amber-800' : 'border-gray-300 hover:bg-gray-50'}`}
          >
            Has held UIRs ({heldRowCount})
          </button>
        )}
        {activeTab === 'queue' && canEdit && (
          <button type="button" onClick={bulkConfirm} disabled={pending || highPairs.length === 0}
            className="h-9 rounded-md bg-green-600 px-3 text-sm font-medium text-white hover:bg-green-700 disabled:opacity-40">
            Confirm all High-confidence ({highPairs.length})
          </button>
        )}
        {activeTab === 'queue' && canEdit && (
          <span className="hidden md:inline text-xs text-gray-400" aria-hidden>
            j/k to move · Enter confirms top match
          </span>
        )}
        {filtersActive && (
          <button type="button" onClick={clearFilters} className="h-9 rounded-md border border-gray-300 px-3 text-sm text-gray-700 hover:bg-gray-50">
            Clear filters
          </button>
        )}
        <div className="ml-auto flex items-center gap-2">
          {mapPoints.length > 0 && (
            <button type="button" onClick={() => setShowMap((v) => !v)} aria-pressed={showMap}
              className="h-9 rounded-md border border-gray-300 px-3 text-sm font-medium hover:bg-gray-50">
              {showMap ? 'Hide map' : `Map (${mapPoints.length})`}
            </button>
          )}
          <button type="button" onClick={exportCsv} className="h-9 rounded-md border border-gray-300 px-3 text-sm font-medium hover:bg-gray-50">
            Export CSV
          </button>
          <span className="text-sm text-gray-600">{total} {activeTab === 'queue' ? 'in queue' : 'shown'}</span>
        </div>
      </div>

      {activeTab === 'linked' && (
        <div className="mb-3 flex flex-wrap items-center gap-2" role="group" aria-label="Needs action">
          <span className="text-xs text-gray-500">Needs action:</span>
          {(Object.keys(LINKED_FLAG_LABELS) as (keyof typeof LINKED_FLAG_LABELS)[]).map((f) => {
            const n = linkedList.filter((r) => linkedFlag(r).flag === f).length
            return (
              <button key={f} type="button" aria-pressed={flag === f} onClick={() => { setFlag(flag === f ? '' : f); if (flag !== f) setStatusFor('linked', 'all') }}
                className={`rounded-full border px-3 py-1 text-xs font-medium ${flag === f ? 'border-red-400 bg-red-50 text-red-700' : 'border-gray-300 text-gray-700 hover:bg-gray-50'}`}>
                {LINKED_FLAG_LABELS[f]} ({n})
              </button>
            )
          })}
        </div>
      )}

      {showMap && mapPoints.length > 0 && <ReconcileMapPanel points={mapPoints} />}

      <ReconcilePager page={page} perPage={perPage} total={total} setPage={setPage} setPerPage={setPerPage} position="top" />

      {activeTab === 'queue' && heldFailed && (
        <p role="status" className="mb-3 text-sm text-amber-700">{loadFailedText('held UIR counts')}</p>
      )}

      {report.storesLinkedElsewhere.length > 0 && (
        <details className="mb-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800" data-testid="linked-elsewhere">
          <summary className="cursor-pointer font-medium">
            {report.storesLinkedElsewhere.length} store{report.storesLinkedElsewhere.length === 1 ? ' is' : 's are'} linked to a detachment that is not in this view
          </summary>
          <p className="mt-1 text-xs">Not a McDonald&rsquo;s detachment, or one you cannot see. These stores are in none of the lists below.</p>
          <ul className="mt-1 list-disc pl-5 text-xs">
            {report.storesLinkedElsewhere.map((s) => <li key={s.id}>{s.store_name} <span className="font-mono">{s.store_code}</span></li>)}
          </ul>
        </details>
      )}

      {/* List */}
      <div className="space-y-2" role="tabpanel" aria-label={TAB_LABELS[activeTab]}>
        {total === 0 && (
          <div className="rounded-lg border border-dashed border-gray-300 px-4 py-10 text-center text-gray-500">
            {EMPTY_TEXT[activeTab]}
          </div>
        )}
        {activeTab === 'queue' && pageRows.map((row, i) => (
          <ReconRowCard
            key={row.detachment.id} row={row} active={i === activeIdx} canEdit={canEdit} pending={pending} asOf={asOf}
            unlinkedStores={unlinkedStores} closedStores={closedStores}
            onFocus={() => setActiveIdx(i)}
            onConfirm={(store) => confirmLink(row, store)}
            onClassify={(c) => classify(row, c)}
          />
        ))}
        {activeTab === 'linked' && pageLinked.map((row) => (
          <LinkedRowCard key={row.store.id} row={row} canEdit={canEdit} canOpenAdmin={canOpenAdmin} pending={pending} asOf={asOf} onUnlink={() => requestUnlink(row)} />
        ))}
        {activeTab === 'classified' && pageClassified.map((row) => <ClassifiedRowCard key={row.detachment.id} row={row} asOf={asOf} canEdit={canEdit} pending={pending} openStores={openStores} onChange={(to) => changeClass(row, to)} onEditRoving={(store, add) => editRoving(row, store, add)} canOpenHeld={canOpenHeld} />)}
        {activeTab === 'stores' && pageStores.map((s) => <UnlinkedStoreCard key={s.id} store={s} />)}
      </div>

      {total > 0 && <ReconcilePager page={page} perPage={perPage} total={total} setPage={setPage} setPerPage={setPerPage} position="bottom" />}

      <ConfirmActionDialog
        open={bulkOpen}
        onOpenChange={setBulkOpen}
        title={`Confirm ${bulkPairs.length} high-confidence link${bulkPairs.length === 1 ? '' : 's'}?`}
        description="Each detachment is linked to its top suggested store. Any pair that is no longer a high-confidence match is skipped."
        confirmLabel="Link"
        pendingLabel="Linking…"
        pending={pending}
        onConfirm={runBulkConfirm}
      />

      <ConfirmActionDialog
        open={unlinkOpen}
        onOpenChange={setUnlinkOpen}
        title={unlinkTarget ? `Unlink ${unlinkTarget.detachment.name} from ${unlinkTarget.store.store_name}?` : 'Unlink?'}
        description="The detachment goes back to the To reconcile list and the store becomes unlinked. Guards and sound-offs are not changed."
        confirmLabel="Unlink"
        pendingLabel="Unlinking…"
        pending={pending}
        onConfirm={runUnlink}
      />

      <ConfirmActionDialog
        open={classOpen}
        onOpenChange={setClassOpen}
        title={classTarget ? `${classTarget.to === null ? 'Return' : 'Change'} ${classTarget.row.detachment.name}${classTarget.to === null ? ' to the queue' : ` to "${CLASSIFICATION_LABELS[classTarget.to]}"`}?` : 'Change class?'}
        description={classTarget ? `This post is no longer roving, so its ${classTarget.row.rovingStores?.length ?? 0} store${(classTarget.row.rovingStores?.length ?? 0) === 1 ? ' is' : 's are'} removed from it and its reports are decided again. This cannot be undone: the stores would have to be added again by hand.` : ''}
        confirmLabel={classTarget?.to === null ? 'Return to queue' : 'Change class'}
        pendingLabel="Saving…"
        pending={pending}
        onConfirm={runConfirmedChangeClass}
      />

      {/* Toast */}
      {toast && (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-50 flex items-center gap-3 rounded-lg bg-gray-900 px-4 py-2 text-sm text-white shadow-lg">
          <span>{toast.msg}</span>
          {toast.undo && <button onClick={toast.undo} disabled={pending} className="font-semibold text-blue-300 hover:text-blue-200 disabled:opacity-40">Undo</button>}
          <button onClick={() => setToast(null)} aria-label="Dismiss" className="text-gray-400 hover:text-white">✕</button>
        </div>
      )}
    </div>
  )
}
