// app/dashboard/admin/human-resources/experience/awards/AwardsWorklistClient.tsx
'use client'
import { useEffect, useMemo, useState, useTransition, type ReactNode } from 'react'
import Link from 'next/link'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import {
  AlertTriangle, Award, ClipboardCheck, Download, Undo2, UserCheck, UserMinus, Users,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Toggle } from '@/components/ui/toggle'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { monthTick } from '@/lib/experience/trend-clip'
import { AWARDS_MAX_BATCH, exitReasonLabel, milestoneAwardKey } from '@/lib/experience/constants'
import { daysLateMilestone, isOverdueMilestone } from '@/lib/experience/selectors'
import type { MilestoneAwardRow } from '@/lib/experience/types'
import { markAwarded, markPrepared, markSkipped, revertMilestoneAward, revertMilestoneAwards, type MilestoneKey } from './actions'
import { MILESTONE_TIERS, tierAllowsCertificate } from '../tiers'
import { AwardStamp } from '@/components/experience/AwardStamp'
import { AwardCertificateLink } from '@/components/experience/AwardCertificateLink'
import { TAP_MD, TAP_ICON_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { actionFailureText } from '@/lib/ui/failure-text'
import { SIGNED_OUT_NOTE, isSignedOutRejection } from '@/lib/auth/signed-out'

const PER_PAGE = 25
const MAX_NOTE_LEN = 500
const profileHref = (id: string) => `/dashboard/admin/human-resources/employees/${id}`

const tierBadge = (years: number) => MILESTONE_TIERS.find(t => t.years === years)?.badge ?? 'bg-gray-100 text-gray-700'
const tierLabel = (years: number) => MILESTONE_TIERS.find(t => t.years === years)?.label ?? `${years}-year`

function rowKey(r: { id: string; milestoneYears: number; anniversaryDate: string }): string {
  return milestoneAwardKey(r.id, r.milestoneYears, r.anniversaryDate)
}

/** A `run` call rejected (network drop / deploy) partway through runBatched. Carries
 *  the progress so far so the rejected-call message can still say how many rows
 *  are done; the raw exception is deliberately NOT kept (never shown to users).
 *  `signedOut` marks a signed-out rejection that came after earlier chunks had committed;
 *  `done` is the targets of those committed chunks. */
class BatchRejected extends Error {
  constructor(
    readonly completed: number, readonly requested: number, readonly signedOut = false,
    readonly done: MilestoneAwardRow[] = [],
  ) {
    super('batch run rejected')
  }
}

/** Runs `run` once per <=AWARDS_MAX_BATCH slice of `targets`, sequentially
 *  (each chunk awaited before the next starts). Stops at the first failed
 *  chunk and surfaces how many items had already succeeded, rather than
 *  losing that progress behind a single aggregate error — a select-all on a
 *  first-adoption backlog can exceed the per-call cap the server actions
 *  enforce (MAX_BATCH there = AWARDS_MAX_BATCH here). A REJECTED chunk is rethrown
 *  as BatchRejected so the completed count survives it too (a signed-out one with nothing completed is rethrown as is). */
async function runBatched<T extends MilestoneAwardRow>(
  targets: T[],
  run: (chunk: T[]) => Promise<{ ok: true; count: number } | { ok: false; error: string }>,
): Promise<{ ok: true; count: number } | { ok: false; error: string }> {
  let total = 0
  for (let i = 0; i < targets.length; i += AWARDS_MAX_BATCH) {
    const slice = targets.slice(i, i + AWARDS_MAX_BATCH)
    let res: Awaited<ReturnType<typeof run>>
    try {
      res = await run(slice)
    } catch (e) {
      // A signed-out rejection with nothing completed passes through unchanged; after completed chunks it keeps the count and carries the
      // signed-out flag, so runAndRepaint shows the signed-out note plus the count and skips the re-read.
      const signedOut = isSignedOutRejection(e)
      if (signedOut && total === 0) throw e
      throw new BatchRejected(total, targets.length, signedOut, targets.slice(0, i))
    }
    if (!res.ok) {
      return total > 0
        ? { ok: false, error: `${res.error} (${total} of ${targets.length} already completed)` }
        : { ok: false, error: res.error }
    }
    total += res.count
  }
  return { ok: true, count: total }
}

const ROWS_UPDATED = 'Some rows may already be updated.'

type Tab = 'pending' | 'prepared' | 'awarded' | 'skipped'
/** 'all' or one milestone year — the chips are generated from MILESTONE_TIERS,
 *  so this stays a plain number rather than a literal union that would have to
 *  be edited every time a rung is added to the ladder. */
type TierFilter = 'all' | number
/** Roster facet: does this milestone belong to someone still on the roster?
 *  `exited` rows are the ones whose anniversary landed inside a closed
 *  terminal episode (the `exited` field — see lib/experience/types.ts). The
 *  first-adoption backlog is overwhelmingly exited-guard reconstructions, so
 *  without this facet there is no way to bulk-action them without sweeping
 *  currently-employed guards along with them. */
type RosterFilter = 'all' | 'exited' | 'active'

/** One shared chip shape for every facet control (tier / roster / chase) so the
 *  filter row reads as one system. h-8 (not h-7) keeps the hit area comfortable
 *  without breaking the row's rhythm; the toggle variants supply the focus ring
 *  and disabled treatment. */
const CHIP = cn(
  'h-8 rounded-full border-transparent bg-gray-100 px-2.5 text-xs font-semibold text-gray-500 ' +
  'hover:bg-gray-200 hover:text-gray-700 data-[state=on]:border-transparent',
  TAP_MD,
)

/** Selected-state colour per tier, mirroring that tier's badge in the table so
 *  the chip and the row badge read as the same object.
 *
 *  Written out LITERALLY rather than derived from MILESTONE_TIERS[].badge:
 *  Tailwind resolves classes by scanning source text, so a composed string like
 *  `data-[state=on]:${t.badge}` never appears in the source and the utilities
 *  are simply never generated — the chips would silently render unstyled. The
 *  drift risk that buys is covered by a test asserting this map matches
 *  MILESTONE_TIERS exactly. */
const TIER_ON: Record<number, string> = {
  30: 'data-[state=on]:bg-indigo-100 data-[state=on]:text-indigo-800',
  25: 'data-[state=on]:bg-violet-100 data-[state=on]:text-violet-800',
  20: 'data-[state=on]:bg-rose-100 data-[state=on]:text-rose-800',
  15: 'data-[state=on]:bg-orange-100 data-[state=on]:text-orange-800',
  10: 'data-[state=on]:bg-amber-100 data-[state=on]:text-amber-800',
  5: 'data-[state=on]:bg-emerald-100 data-[state=on]:text-emerald-700',
  1: 'data-[state=on]:bg-sky-100 data-[state=on]:text-sky-700',
}
export const TIER_ON_FOR_TEST = TIER_ON

const ROSTER_META: { key: RosterFilter; label: string; onClass: string; title: string; icon: ReactNode }[] = [
  {
    key: 'all', label: 'All', title: 'Every milestone, on-roster or not',
    onClass: 'data-[state=on]:bg-gray-900 data-[state=on]:text-white',
    icon: <Users className="size-3" aria-hidden />,
  },
  {
    key: 'active', label: 'On roster', title: 'Only guards still on the roster',
    onClass: 'data-[state=on]:bg-emerald-600 data-[state=on]:text-white',
    icon: <UserCheck className="size-3" aria-hidden />,
  },
  {
    key: 'exited', label: 'Exited', title: 'Only guards who had already left when the milestone landed',
    onClass: 'data-[state=on]:bg-gray-600 data-[state=on]:text-white',
    icon: <UserMinus className="size-3" aria-hidden />,
  },
]

const TAB_META: { key: Tab; label: string; activeClass: string }[] = [
  { key: 'pending', label: 'Pending', activeClass: 'bg-gray-900 text-white' },
  { key: 'prepared', label: 'Prepared', activeClass: 'bg-amber-600 text-white' },
  { key: 'awarded', label: 'Awarded', activeClass: 'bg-emerald-600 text-white' },
  { key: 'skipped', label: 'Skipped', activeClass: 'bg-gray-500 text-white' },
]

const EMPTY_MESSAGE: Record<Tab, string> = {
  pending: 'All caught up — no pending milestones for this filter.',
  prepared: 'Nothing prepared yet for this filter.',
  awarded: 'No awards issued yet for this filter.',
  skipped: 'Nothing skipped for this filter.',
}

function RowActions({
  tab, disabled, onPrepare, onSkip, onAward, onRevert,
}: {
  tab: Tab
  disabled: boolean
  onPrepare: () => void
  onSkip: () => void
  onAward: () => void
  onRevert: () => void
}) {
  if (tab === 'pending') {
    return (
      <div className="flex gap-1.5">
        <button type="button" disabled={disabled} onClick={onPrepare}
          className={cn('rounded-md border border-emerald-300 bg-emerald-50 px-2.5 py-1 text-xs font-semibold text-emerald-700 hover:bg-emerald-100 disabled:opacity-50', TAP_MD)}>
          Prepare
        </button>
        <button type="button" disabled={disabled} onClick={onSkip}
          className={cn('rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs font-medium text-gray-600 hover:bg-gray-50 disabled:opacity-50', TAP_MD)}>
          Skip
        </button>
      </div>
    )
  }
  if (tab === 'prepared') {
    return (
      <div className="flex gap-1.5">
        <button type="button" disabled={disabled} onClick={onAward}
          className={cn('rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1 text-xs font-semibold text-amber-800 hover:bg-amber-100 disabled:opacity-50', TAP_MD)}>
          Award
        </button>
        <button type="button" disabled={disabled} onClick={onSkip}
          className={cn('rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs font-medium text-gray-600 hover:bg-gray-50 disabled:opacity-50', TAP_MD)}>
          Skip
        </button>
        <button type="button" disabled={disabled} onClick={onRevert}
          className={cn('rounded-md border px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50', TAP_MD)}>
          Revert
        </button>
      </div>
    )
  }
  // awarded or skipped — the only reachable transition from here is one step back.
  return (
    <button type="button" disabled={disabled} onClick={onRevert}
      className={cn('rounded-md border px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50', TAP_MD)}>
      Revert
    </button>
  )
}

/** Bulk Revert is the one bulk action that UNDOES issued work — on the Awarded
 *  tab it withdraws certificates HR may already have printed. It gets the
 *  destructive treatment plus a confirm step (the repo's precedent for bulk
 *  destructive actions — see components/admin/queue-page/BulkActionBar), rather
 *  than firing on a single click like the forward transitions do. */
function BulkRevertButton({
  count, tab, disabled, onConfirm,
}: {
  count: number
  tab: Tab
  disabled: boolean
  onConfirm: () => void
}) {
  const target = tab === 'awarded' ? 'awarded' : tab === 'skipped' ? 'skipped' : 'prepared'
  const outcome =
    tab === 'awarded'
      ? 'They go back to Prepared — the award stamp and any printed certificate are withdrawn.'
      : tab === 'skipped'
        ? 'They go back to Prepared, or to Pending if they were skipped without being prepared first.'
        : 'They go back to Pending and their preparation stamp is removed.'
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button type="button" size="sm" variant="destructive" disabled={disabled} className={TAP_MD}>
          <Undo2 aria-hidden /> Revert ({count})
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle>
            Revert {count} {target} milestone{count === 1 ? '' : 's'}?
          </AlertDialogTitle>
          <AlertDialogDescription>
            {outcome} Each one steps back exactly one state — nothing is deleted beyond
            the stamp being undone, and you can re-apply the action afterwards.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel className={TAP_MD}>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm} className={TAP_MD}>
            Revert {count}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function toKeys(targets: MilestoneAwardRow[]): MilestoneKey[] {
  return targets.map(r => ({ employeeId: r.id, milestoneYears: r.milestoneYears, anniversaryDate: r.anniversaryDate }))
}

function toAwardIds(targets: MilestoneAwardRow[]): string[] {
  return targets.map(r => r.awardId).filter((id): id is string => id != null)
}

export function AwardsWorklistClient({
  today, months, rows,
}: {
  today: string
  months: string[] // oldest -> newest, 12 entries
  rows: MilestoneAwardRow[]
}) {
  const safeRefresh = useSafeRefresh()
  const [tab, setTab] = useState<Tab>('pending')
  const [tier, setTier] = useState<TierFilter>('all')
  const [month, setMonth] = useState<string>(today.slice(0, 7))
  const [search, setSearch] = useState('')
  const [overdueOnly, setOverdueOnly] = useState(false)
  const [roster, setRoster] = useState<RosterFilter>('all')
  const [page, setPage] = useState(1)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  // Rows whose transition committed in a chunk before a signed-out rejection. That path skips the re-read, so they still show their old
  // status here; they stay locked (no selection, no row actions) until the server sends fresh rows.
  const [doneKeys, setDoneKeys] = useState<Set<string>>(new Set())
  const [note, setNote] = useState('')
  const [actionError, setActionError] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()

  const monthsNewestFirst = useMemo(() => [...months].reverse(), [months])
  const searchNorm = search.trim().toLowerCase()
  // Every tab is selectable: pending/prepared for forward transitions, and
  // awarded/skipped so a bulk action can be undone in bulk — an 800-row sweep
  // that could only be reversed one click at a time is not really reversible.
  const isSelectableTab = true
  // Reverting is defined for any row that HAS a DB award row (i.e. anything
  // already actioned); a pending row has nothing to step back to.
  const canBulkRevert = tab !== 'pending'

  // Facet filters (tier + month + search) — shared by all four status tabs so tab
  // counts reflect "how many for THIS filter", not the whole set.
  const facetRows = useMemo(() => rows.filter(r => {
    if (tier !== 'all' && r.milestoneYears !== tier) return false
    if (month !== 'all' && r.monthKey !== month) return false
    // Roster is a row-attribute facet (like tier/month/search), so it narrows
    // the tab counts and the overdue chip too — unlike "Overdue only", which
    // is layered on afterwards so the chip keeps reporting the true total.
    if (roster === 'exited' && !r.exited) return false
    if (roster === 'active' && r.exited) return false
    if (searchNorm) {
      const hay = `${r.name} ${r.code ?? ''} ${r.detachment}`.toLowerCase()
      if (!hay.includes(searchNorm)) return false
    }
    return true
  }), [rows, tier, month, searchNorm, roster])

  // Overdue count for the Pending tab's attention chip — always computed off
  // facetRows (tier/month/search applied, "Overdue only" NOT applied) so the
  // chip keeps reporting the true overdue count regardless of whether the
  // toggle below is on.
  const overduePendingCount = useMemo(
    () => facetRows.reduce((n, r) => (r.status === 'pending' && isOverdueMilestone(r, today) ? n + 1 : n), 0),
    [facetRows, today],
  )

  // "Overdue only" composes like any other facet filter — narrows the same
  // shared set the tab counts are drawn from, so flipping it on collapses
  // every non-pending tab to 0 (overdue is only ever defined for pending rows).
  const visibleRows = useMemo(
    () => (overdueOnly ? facetRows.filter(r => isOverdueMilestone(r, today)) : facetRows),
    [facetRows, overdueOnly, today],
  )

  const counts = useMemo(() => ({
    pending: visibleRows.filter(r => r.status === 'pending').length,
    prepared: visibleRows.filter(r => r.status === 'prepared').length,
    awarded: visibleRows.filter(r => r.status === 'awarded').length,
    skipped: visibleRows.filter(r => r.status === 'skipped').length,
  }), [visibleRows])

  const tabRows = useMemo(() => visibleRows.filter(r => r.status === tab), [visibleRows, tab])
  const selectableRows = useMemo(() => tabRows.filter(r => !doneKeys.has(rowKey(r))), [tabRows, doneKeys])

  // A fresh read of the rows (the next successful refresh) replaces the stale statuses, so the lock is no longer needed.
  useEffect(() => { setDoneKeys(prev => (prev.size === 0 ? prev : new Set())) }, [rows])

  const sortedRows = useMemo(() => {
    const copy = [...tabRows]
    if (tab === 'pending') {
      // Oldest anniversary first — the most-overdue awards surface at the top.
      copy.sort((a, b) => (a.anniversaryDate < b.anniversaryDate ? -1 : a.anniversaryDate > b.anniversaryDate ? 1 : a.name.localeCompare(b.name)))
    } else {
      const stampOf = (r: MilestoneAwardRow) =>
        (tab === 'prepared' ? r.prepared : tab === 'awarded' ? r.awarded : r.skipped)?.at ?? ''
      copy.sort((a, b) => {
        const at = stampOf(a)
        const bt = stampOf(b)
        return at < bt ? 1 : at > bt ? -1 : 0
      })
    }
    return copy
  }, [tabRows, tab])

  // Reset to page 1 whenever any filter/tab changes.
  useEffect(() => { setPage(1) }, [tab, tier, month, searchNorm, overdueOnly, roster])

  // Clear selection (+ note + inline error) on every tab switch — selection
  // semantics don't carry across statuses.
  useEffect(() => {
    setSelected(new Set())
    setNote('')
    setActionError(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab])

  // Prune the checked-set to whatever is still in the active tab's filtered set
  // whenever filters change — hidden rows (moved off-filter, or transitioned
  // elsewhere) can never be silently swept into a later bulk action.
  useEffect(() => {
    setSelected(prev => {
      const allowed = new Set(selectableRows.map(rowKey))
      let changed = false
      const next = new Set<string>()
      for (const k of prev) {
        if (allowed.has(k)) next.add(k)
        else changed = true
      }
      return changed ? next : prev
    })
  }, [selectableRows])

  const totalPages = Math.max(1, Math.ceil(sortedRows.length / PER_PAGE))
  const pageRows = sortedRows.slice((page - 1) * PER_PAGE, page * PER_PAGE)

  const selectedRows = useMemo(() => selectableRows.filter(r => selected.has(rowKey(r))), [selectableRows, selected])
  const allFilteredSelected = isSelectableTab && selectableRows.length > 0 && selectableRows.every(r => selected.has(rowKey(r)))
  const someFilteredSelected = isSelectableTab && !allFilteredSelected && selectableRows.some(r => selected.has(rowKey(r)))

  function toggleRow(r: MilestoneAwardRow) {
    setSelected(prev => {
      const next = new Set(prev)
      const k = rowKey(r)
      if (next.has(k)) next.delete(k)
      else next.add(k)
      return next
    })
  }

  function toggleSelectAll() {
    setSelected(allFilteredSelected ? new Set() : new Set(selectableRows.map(rowKey)))
  }

  function clearSelection() {
    setSelected(new Set())
    setNote('')
    setActionError(null)
  }

  function resolveNote(useBatchNote: boolean): string | undefined {
    const trimmed = note.trim()
    return useBatchNote && trimmed !== '' ? trimmed : undefined
  }

  // The awards actions no longer revalidate, and an earlier chunk (or part of a
  // failed one) may already have landed — so every attempted run repaints exactly
  // once: success, returned failure, or a rejected action (network / deploy).
  function runAndRepaint(
    verb: string, label: string,   // rejected-call message + breadcrumb (PR B)
    partial: string,               // what a rejected call may already have done
    work: () => Promise<{ ok: true } | { ok: false; error: string }>,
    onSuccess?: () => void,
  ) {
    startTransition(async () => {
      let signedOut = false
      try {
        const res = await work()
        // The server answered (ok or a returned error): drop a stale connection-lost toast. The repaint in finally covers any refresh it owed.
        noteServerReached()
        if (!res.ok) setActionError(res.error)
        else onSuccess?.()
      } catch (e) {
        signedOut = isSignedOutRejection(e) || (e instanceof BatchRejected && e.signedOut)
        // PR B convention: no raw exception text; a static breadcrumb label.
        addBreadcrumbLazy('action.rejected', `awards:${label}`)
        const progress = e instanceof BatchRejected && e.completed > 0
          ? ` (${e.completed} of ${e.requested} already completed)`
          : ''
        setActionError(`${signedOut ? SIGNED_OUT_NOTE : actionFailureText(e, `${verb} failed — check your connection and try again. ${partial}`)}${progress}`)
        // Chunks that committed before ANY rejection (signed out, or a dropped connection whose recovery probe re-reads nothing) must not be sent
        // again: drop the selection and lock those rows. The lock clears when fresh rows arrive (see the effect on `rows`).
        if (progress && e instanceof BatchRejected) {
          setSelected(new Set())
          setDoneKeys(prev => new Set([...prev, ...e.done.map(rowKey)]))
        }
      } finally {
        // Every repaint probes first so a dropped connection cannot hard-reload the page; awaited inside the transition, so the controls stay locked
        // until the refreshed rows land.
        if (signedOut) { /* signed out: a re-read would redirect to /login; rows that did commit are locked in doneKeys instead (as they are after any rejection) */ } else await safeRefresh({ startTransition })
      }
    })
  }

  function handlePrepare(targets: MilestoneAwardRow[], useBatchNote: boolean) {
    if (targets.length === 0) return
    setActionError(null)
    const noteArg = resolveNote(useBatchNote)
    runAndRepaint('Prepare', 'prepare', ROWS_UPDATED, () => runBatched(targets, async chunk => {
      const r = await markPrepared(toKeys(chunk), noteArg)
      return r.ok ? { ok: true, count: r.prepared } : r
    }), clearSelection)
  }

  function handleAward(targets: MilestoneAwardRow[], useBatchNote: boolean) {
    if (targets.length === 0) return
    setActionError(null)
    const noteArg = resolveNote(useBatchNote)
    runAndRepaint('Award', 'award', ROWS_UPDATED, () => runBatched(targets, async chunk => {
      const r = await markAwarded(toAwardIds(chunk), noteArg)
      return r.ok ? { ok: true, count: r.awarded } : r
    }), clearSelection)
  }

  function handleSkip(targets: MilestoneAwardRow[], useBatchNote: boolean) {
    if (targets.length === 0) return
    setActionError(null)
    const noteArg = resolveNote(useBatchNote)
    runAndRepaint('Skip', 'skip', ROWS_UPDATED, () => runBatched(targets, async chunk => {
      const pendingTargets = chunk.filter(r => r.status === 'pending')
      const preparedTargets = chunk.filter(r => r.status === 'prepared')
      const r = await markSkipped({ pending: toKeys(pendingTargets), preparedIds: toAwardIds(preparedTargets) }, noteArg)
      return r.ok ? { ok: true, count: r.skipped } : r
    }), clearSelection)
  }

  function handleRevert(awardId: string) {
    setActionError(null)
    runAndRepaint('Revert', 'revert', 'The row may already be reverted.', () => revertMilestoneAward(awardId))
  }

  function handleBulkRevert(targets: MilestoneAwardRow[]) {
    if (targets.length === 0) return
    setActionError(null)
    runAndRepaint('Revert', 'bulk-revert', 'Some rows may already be reverted.', () => runBatched(targets, async chunk => {
      const r = await revertMilestoneAwards(toAwardIds(chunk))
      return r.ok ? { ok: true, count: r.reverted } : r
    }), clearSelection)
  }

  const exportHref = useMemo(() => {
    const sp = new URLSearchParams()
    sp.set('type', 'awards')
    sp.set('status', tab)
    sp.set('month', month)
    sp.set('tier', tier === 'all' ? 'all' : String(tier))
    if (searchNorm) sp.set('q', search.trim())
    if (overdueOnly) sp.set('overdue', '1')
    if (roster !== 'all') sp.set('roster', roster)
    return `/dashboard/admin/human-resources/experience/export?${sp.toString()}`
  }, [tab, month, tier, search, searchNorm, overdueOnly, roster])

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div role="group" aria-label="Award status" className="flex rounded-md border overflow-hidden">
          {TAB_META.map((t, i) => (
            <button key={t.key} type="button" aria-pressed={tab === t.key} onClick={() => setTab(t.key)}
              className={cn(
                'inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium',
                i > 0 && 'border-l',
                tab === t.key ? t.activeClass : 'bg-white text-gray-700 hover:bg-gray-50',
                TAP_MD,
              )}>
              <span>{t.label} ({counts[t.key]})</span>
              {t.key === 'pending' && overduePendingCount > 0 && (
                <span
                  title={`${overduePendingCount} pending milestone${overduePendingCount === 1 ? '' : 's'} past their anniversary date`}
                  className={cn(
                    'inline-flex items-center rounded-full px-1.5 py-0.5 text-[10px] font-bold',
                    tab === t.key ? 'bg-white/25 text-white' : 'bg-red-100 text-red-700',
                  )}>
                  {overduePendingCount} overdue
                </span>
              )}
            </button>
          ))}
        </div>

        <a href={exportHref} download
          className={cn('inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50', TAP_MD)}>
          <Download className="size-3.5" aria-hidden /> Export
        </a>
      </div>

      <div className="flex flex-wrap items-end gap-3 rounded-lg border bg-white p-3">
        <div className="space-y-1">
          <span id="awards-tier-label" className="text-xs font-medium text-gray-500">Tier</span>
          {/* ToggleGroup (not hand-rolled aria-pressed buttons) so the chips are
              one roving-tabindex group: Tab reaches the set once, arrow keys move
              within it, and focus rings come from the shared toggle variants
              rather than being absent. The per-tier colours are kept on the
              selected state — they mirror the badge in the table row, so a
              neutral shadcn accent would throw that mapping away. */}
          <ToggleGroup
            type="single" value={String(tier)} onValueChange={v => { if (v) setTier(v === 'all' ? 'all' : Number(v)) }}
            aria-labelledby="awards-tier-label" variant="outline" size="sm"
            className="flex flex-wrap gap-1.5">
            <ToggleGroupItem value="all" aria-label="All tiers"
              className={cn(CHIP, 'data-[state=on]:bg-gray-900 data-[state=on]:text-white')}>
              All
            </ToggleGroupItem>
            {MILESTONE_TIERS.map(t => (
              <ToggleGroupItem key={t.years} value={String(t.years)} aria-label={`${t.label} milestones`}
                className={cn(CHIP, TIER_ON[t.years] ?? '')}>
                {t.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>

        <div className="space-y-1">
          <label htmlFor="awards-month" className="text-xs font-medium text-gray-500">Month</label>
          <select id="awards-month" value={month} onChange={e => setMonth(e.target.value)}
            className={cn('rounded-md border px-2 py-1.5 text-base md:text-sm', TAP_SELECT_MD)}>
            <option value="all">All months</option>
            {monthsNewestFirst.map(m => (
              <option key={m} value={m}>{monthTick(m)}</option>
            ))}
          </select>
        </div>

        <div className="min-w-[200px] flex-1 space-y-1">
          <label htmlFor="awards-search" className="text-xs font-medium text-gray-500">Search</label>
          <input id="awards-search" type="text" value={search} onChange={e => setSearch(e.target.value)}
            placeholder="Name, code, or detachment"
            className={cn('w-full rounded-md border px-2 py-1.5 text-base md:text-sm', TAP_MD)} />
        </div>

        <div className="space-y-1">
          <span id="awards-roster-label" className="text-xs font-medium text-gray-500">Roster</span>
          <ToggleGroup
            type="single" value={roster} onValueChange={v => { if (v) setRoster(v as RosterFilter) }}
            aria-labelledby="awards-roster-label" variant="outline" size="sm"
            className="flex flex-wrap gap-1.5">
            {ROSTER_META.map(r => (
              <ToggleGroupItem key={r.key} value={r.key} title={r.title} aria-label={r.title}
                className={cn(CHIP, r.onClass)}>
                {r.icon}
                {r.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>

        <div className="space-y-1">
          <span className="text-xs font-medium text-gray-500">Chase</span>
          <div>
            <Toggle
              pressed={overdueOnly} variant="outline" size="sm"
              onPressedChange={next => {
                // "Overdue" is only defined for PENDING rows, so switching it on
                // from any other tab would silently empty the list. Carry the
                // user to Pending instead of leaving them on a dead end.
                if (next && tab !== 'pending') setTab('pending')
                setOverdueOnly(next)
              }}
              title="Show only pending milestones whose anniversary has already passed"
              aria-label="Show only pending milestones whose anniversary has already passed"
              className={cn(CHIP, 'data-[state=on]:bg-red-600 data-[state=on]:text-white')}>
              <AlertTriangle className="size-3" aria-hidden />
              Overdue only
            </Toggle>
          </div>
        </div>
      </div>

      <div className="rounded-lg border bg-white p-4">
        {isSelectableTab && selected.size > 0 && (
          <div className="mb-3 flex flex-wrap items-center gap-2.5 rounded-xl border border-gray-300 bg-white/95 px-4 py-2.5 shadow-sm">
            {/* Live region so the running selection count is announced as rows
                are ticked — matches the shared BulkActionBar's treatment. */}
            <span className="text-sm font-semibold text-gray-900" role="status" aria-live="polite" aria-atomic="true">
              {selected.size} selected
            </span>
            {/* A note only accompanies a FORWARD transition; revert clears the
                stamp it would have been attached to, so hide it when the only
                available bulk action is Revert. */}
            {tab !== 'awarded' && tab !== 'skipped' && (
              <>
                <label htmlFor="awards-batch-note" className="sr-only">Optional note for this batch</label>
                <input id="awards-batch-note" type="text" value={note}
                  onChange={e => setNote(e.target.value.slice(0, MAX_NOTE_LEN))}
                  placeholder="Optional note for this batch" maxLength={MAX_NOTE_LEN}
                  className={cn('min-w-[180px] flex-1 rounded-md border px-2 py-1.5 text-base md:text-sm', TAP_MD)} />
              </>
            )}
            {tab === 'pending' && (
              <Button type="button" size="sm" variant="success" disabled={isPending}
                onClick={() => handlePrepare(selectedRows, true)} className={TAP_MD}>
                <ClipboardCheck aria-hidden /> Mark prepared ({selected.size})
              </Button>
            )}
            {tab === 'prepared' && (
              <Button type="button" size="sm" disabled={isPending}
                onClick={() => handleAward(selectedRows, true)}
                className={cn('bg-amber-600 text-white hover:bg-amber-700 focus-visible:ring-amber-600/30', TAP_MD)}>
                <Award aria-hidden /> Mark awarded ({selected.size})
              </Button>
            )}
            {tab !== 'awarded' && tab !== 'skipped' && (
              <Button type="button" size="sm" variant="outline" disabled={isPending}
                onClick={() => handleSkip(selectedRows, true)} className={TAP_MD}>
                Skip ({selected.size})
              </Button>
            )}
            {canBulkRevert && (
              <BulkRevertButton count={selected.size} tab={tab} disabled={isPending}
                onConfirm={() => handleBulkRevert(selectedRows)} />
            )}
            <Button type="button" size="sm" variant="ghost" disabled={isPending} onClick={clearSelection} className={TAP_MD}>
              Clear
            </Button>
          </div>
        )}

        {/* role="alert" so a failed bulk action is announced, not just painted. */}
        {actionError && (
          <p role="alert" className="mb-2 flex items-center gap-1.5 text-sm text-red-600">
            <AlertTriangle className="size-4 shrink-0" aria-hidden />
            {actionError}
          </p>
        )}

        {pageRows.length === 0 ? (
          <p className="py-8 text-center text-sm text-gray-400">{EMPTY_MESSAGE[tab]}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full whitespace-nowrap text-sm">
              <thead>
                <tr className="border-b text-left text-xs font-medium text-gray-500">
                  {isSelectableTab && (
                    <th className="w-8 py-2 pr-2">
                      <label className={cn(TAP_ICON_MD, 'flex items-center justify-center')}>
                        {/* tap-ok: native checkbox — the wrapping <label> above is the 44px square and forwards the tap */}
                        <input type="checkbox"
                          aria-label={`Select all ${selectableRows.length} ${tab} awards in this filter`}
                          title={`Select all ${selectableRows.length} ${tab} awards in this filter`}
                          disabled={selectableRows.length === 0}
                          checked={allFilteredSelected}
                          ref={el => { if (el) el.indeterminate = someFilteredSelected }}
                          onChange={toggleSelectAll}
                          className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500" />
                      </label>
                    </th>
                  )}
                  <th className="py-2 pr-3">Name</th>
                  <th className="py-2 pr-3">Code</th>
                  <th className="py-2 pr-3">Detachment</th>
                  <th className="py-2 pr-3">Milestone</th>
                  <th className="py-2 pr-3">Anniversary date</th>
                  {tab === 'prepared' && <th className="py-2 pr-3">Prepared</th>}
                  {tab === 'awarded' && (
                    <>
                      <th className="py-2 pr-3">Prepared</th>
                      <th className="py-2 pr-3">Awarded</th>
                    </>
                  )}
                  {tab === 'skipped' && <th className="py-2 pr-3">Skipped</th>}
                  <th className="py-2 pr-3">Action</th>
                </tr>
              </thead>
              <tbody>
                {pageRows.map(r => {
                  const k = rowKey(r)
                  const done = doneKeys.has(k)
                  return (
                    <tr key={k} className="border-b last:border-0">
                      {isSelectableTab && (
                        <td className="py-2 pr-2 align-top">
                          <label className={cn(TAP_ICON_MD, 'flex items-center justify-center')}>
                            {/* tap-ok: native checkbox — the wrapping <label> above is the 44px square and forwards the tap */}
                            <input type="checkbox" checked={selected.has(k)} onChange={() => toggleRow(r)} disabled={done}
                              title={done ? 'Already done' : undefined}
                              aria-label={`Select ${r.name} — ${tierLabel(r.milestoneYears)} milestone on ${r.anniversaryDate}`}
                              className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500" />
                          </label>
                        </td>
                      )}
                      <td className="py-2 pr-3">
                        <div className="flex items-center gap-1.5">
                          <Link href={profileHref(r.id)} className={cn('text-blue-600 hover:underline inline-flex items-center', TAP_MD)}>{r.name}</Link>
                          {r.exited && (
                            <span
                              title={`Exited ${r.exited.date} — ${exitReasonLabel(r.exited.reason)}`}
                              className="inline-flex h-5 shrink-0 items-center rounded-full bg-gray-100 px-1.5 text-[10px] font-medium text-gray-500">
                              Exited {r.exited.date}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-2 pr-3 text-gray-600">{r.code ?? '—'}</td>
                      <td className="py-2 pr-3 text-gray-600">{r.detachment}</td>
                      <td className="py-2 pr-3">
                        <span className={cn('inline-flex h-6 items-center rounded-full px-2 text-xs font-semibold', tierBadge(r.milestoneYears))}>
                          {tierLabel(r.milestoneYears)}
                        </span>
                      </td>
                      <td className="py-2 pr-3 tabular-nums text-gray-600">
                        <div className="flex items-center gap-1.5">
                          <span>{r.anniversaryDate}</span>
                          {tab === 'pending' && isOverdueMilestone(r, today) && (
                            <span className="inline-flex items-center rounded-full border border-red-200 bg-red-50 px-2 py-0.5 text-[10px] font-medium text-red-700 whitespace-nowrap">
                              Overdue · {daysLateMilestone(r.anniversaryDate, today)}d
                            </span>
                          )}
                        </div>
                      </td>
                      {tab === 'prepared' && <td className="py-2 pr-3"><AwardStamp t={r.prepared} /></td>}
                      {tab === 'awarded' && (
                        <>
                          <td className="py-2 pr-3"><AwardStamp t={r.prepared} /></td>
                          <td className="py-2 pr-3"><AwardStamp t={r.awarded} /></td>
                        </>
                      )}
                      {tab === 'skipped' && <td className="py-2 pr-3"><AwardStamp t={r.skipped} /></td>}
                      <td className="py-2 pr-3">
                        <div className="flex items-center gap-1.5" title={done ? 'Already done' : undefined}>
                          {tab === 'awarded' && r.awardId && tierAllowsCertificate(r.milestoneYears) && (
                            <AwardCertificateLink awardId={r.awardId} subjectName={r.name} />
                          )}
                          <RowActions tab={tab} disabled={isPending || done}
                            onPrepare={() => handlePrepare([r], false)}
                            onSkip={() => handleSkip([r], false)}
                            onAward={() => handleAward([r], false)}
                            onRevert={() => { if (r.awardId) handleRevert(r.awardId) }}
                          />
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}

        <div className="flex items-center justify-between px-1 pt-3 text-sm text-gray-600">
          <span>{sortedRows.length} total</span>
          <span className="flex items-center gap-2">
            <button disabled={page <= 1} onClick={() => setPage(p => p - 1)}
              className={cn('rounded border px-2 py-1 disabled:opacity-40', TAP_MD)}>Prev</button>
            <span>Page {page} / {totalPages}</span>
            <button disabled={page >= totalPages} onClick={() => setPage(p => p + 1)}
              className={cn('rounded border px-2 py-1 disabled:opacity-40', TAP_MD)}>Next</button>
          </span>
        </div>
      </div>
    </div>
  )
}
