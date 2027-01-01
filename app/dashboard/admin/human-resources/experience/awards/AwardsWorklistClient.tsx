// app/dashboard/admin/human-resources/experience/awards/AwardsWorklistClient.tsx
'use client'
import { useEffect, useMemo, useState, useTransition, type ReactNode } from 'react'
import Link from 'next/link'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import {
  Award, ClipboardCheck, Download, Undo2, UserCheck, UserMinus, Users, TriangleAlert,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button, buttonVariants } from '@/components/ui/button'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { Panel } from '@/components/ui/panel'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { StatusChip } from '@/components/ui/status-chip'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import RowMenu, { type RowMenuItem } from '@/components/admin/list/RowMenu'
import { PhtDate } from '@/components/datetime/PhtDate'
import { formatDatePHT } from '@/lib/datetime/pht'
import { monthTick } from '@/lib/experience/trend-clip'
import { AWARDS_MAX_BATCH, exitReasonLabel, milestoneAwardKey } from '@/lib/experience/constants'
import { daysLateMilestone, isOverdueMilestone } from '@/lib/experience/selectors'
import type { MilestoneAwardRow } from '@/lib/experience/types'
import { markAwarded, markPrepared, markSkipped, revertMilestoneAward, revertMilestoneAwards, type MilestoneKey } from './actions'
import { MILESTONE_TIERS, tierAllowsCertificate } from '../tiers'
import { AwardStamp } from '@/components/experience/AwardStamp'
import { TAP_MD, TAP_ICON_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

const PER_PAGE = 25
const MAX_NOTE_LEN = 500
const profileHref = (id: string) => `/dashboard/admin/human-resources/employees/${id}`
// The same PDF route AwardCertificateLink opens (the profile card's Print certificate button).
const certificateHref = (awardId: string) =>
  `/dashboard/admin/human-resources/experience/awards/certificate?award=${encodeURIComponent(awardId)}`

const tierLabel = (years: number) => MILESTONE_TIERS.find(t => t.years === years)?.label ?? `${years}-year`

function rowKey(r: { id: string; milestoneYears: number; anniversaryDate: string }): string {
  return milestoneAwardKey(r.id, r.milestoneYears, r.anniversaryDate)
}

/** A `run` call rejected (network drop / deploy) partway through runBatched. Carries
 *  the progress so far so the rejected-call message can still say how many rows
 *  are done; the raw exception is deliberately NOT kept (never shown to users).
 *  `turnedAway` is the fixed sentence of a signed-out or account-gate rejection that came after earlier chunks had
 *  committed; `done` is the targets of those committed chunks. */
class BatchRejected extends Error {
  constructor(
    readonly completed: number, readonly requested: number, readonly turnedAway?: string,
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
 *  as BatchRejected so the completed count survives it too (a turned-away one with nothing completed is rethrown as is). */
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
      // A turned-away call (signed out or account gate) with nothing completed passes through unchanged; after completed chunks it keeps
      // the count and carries its sentence, so runAndRepaint shows that sentence plus the count and skips the re-read.
      const turnedAway = isSignedOutRejection(e) ? actionFailureText(e, '') : undefined
      if (turnedAway && total === 0) throw e
      throw new BatchRejected(total, targets.length, turnedAway, targets.slice(0, i))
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

const ROSTER_META: { key: RosterFilter; label: string; title: string; icon: ReactNode }[] = [
  { key: 'all', label: 'All', title: 'Every milestone, on-roster or not', icon: <Users className="size-3" aria-hidden="true" /> },
  { key: 'active', label: 'On roster', title: 'Only guards still on the roster', icon: <UserCheck className="size-3" aria-hidden="true" /> },
  { key: 'exited', label: 'Exited', title: 'Only guards who had already left when the milestone landed', icon: <UserMinus className="size-3" aria-hidden="true" /> },
]

const TAB_META: { key: Tab; label: string }[] = [
  { key: 'pending', label: 'Pending' },
  { key: 'prepared', label: 'Prepared' },
  { key: 'awarded', label: 'Awarded' },
  { key: 'skipped', label: 'Skipped' },
]

const EMPTY_MESSAGE: Record<Tab, string> = {
  pending: 'All caught up — no pending milestones for this filter.',
  prepared: 'Nothing prepared yet for this filter.',
  awarded: 'No awards issued yet for this filter.',
  skipped: 'Nothing skipped for this filter.',
}

/** A filter / tab control: navy when chosen, outline otherwise (one look for every facet and the status tabs). */
function ToggleButton({
  on, onClick, children, ...rest
}: {
  on: boolean
  onClick: () => void
  children: ReactNode
  title?: string
  'aria-label'?: string
}) {
  return (
    <Button type="button" size="sm" variant={on ? 'default' : 'outline'} aria-pressed={on} onClick={onClick} className={TAP_MD} {...rest}>
      {children}
    </Button>
  )
}

/** A filter chip in a one-Tab-stop group (arrow keys move within it): navy when chosen, outline otherwise, like ToggleButton. */
function ChipItem({
  value, children, ...rest
}: {
  value: string
  children: ReactNode
  title?: string
  'aria-label'?: string
}) {
  return (
    <ToggleGroupItem
      value={value}
      className={cn(
        'h-8 gap-1.5 bg-background px-3 hover:bg-accent hover:text-accent-foreground',
        'data-[state=on]:bg-primary data-[state=on]:text-primary-foreground data-[state=on]:hover:bg-primary/90 data-[state=on]:hover:text-primary-foreground',
        TAP_MD,
      )}
      {...rest}>
      {children}
    </ToggleGroupItem>
  )
}

/** What a revert undoes, per tab: shown in the confirm box (`bulk`: several rows, else one). On the Awarded tab it withdraws certificates HR may already have printed. */
function revertOutcome(tab: Tab, bulk: boolean): string {
  const [they, their, were] = bulk ? ['They go', 'their', 'they were'] : ['It goes', 'its', 'it was']
  return tab === 'awarded'
    ? `${they} back to Prepared — the award stamp and any printed certificate are withdrawn.`
    : tab === 'skipped'
      ? `${they} back to Prepared, or to Pending if ${were} skipped without being prepared first.`
      : `${they} back to Pending and ${their} preparation stamp is removed.`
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
  const defaultMonth = today.slice(0, 7)
  const [tab, setTab] = useState<Tab>('pending')
  const [tier, setTier] = useState<TierFilter>('all')
  const [month, setMonth] = useState<string>(defaultMonth)
  const [search, setSearch] = useState('')
  const [overdueOnly, setOverdueOnly] = useState(false)
  const [roster, setRoster] = useState<RosterFilter>('all')
  const [rawPage, setPage] = useState(1)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  // Rows whose transition committed in a chunk before a signed-out rejection. That path skips the re-read, so they still show their old
  // status here; they stay locked (no selection, no row actions) until the server sends fresh rows.
  const [doneKeys, setDoneKeys] = useState<Set<string>>(new Set())
  const [note, setNote] = useState('')
  const [actionError, setActionError] = useState<string | null>(null)
  // The rows a revert confirm is open for: one row (its menu) or the whole selection (the bulk bar). Nothing is withdrawn until it is confirmed.
  // `status` is the status they had when it opened: a row that changed meanwhile is not reverted (see confirmRevert).
  const [revertTarget, setRevertTarget] = useState<{ rows: MilestoneAwardRow[]; bulk: boolean; status: Tab } | null>(null)
  const [isPending, startTransition] = useTransition()

  const monthsNewestFirst = useMemo(() => [...months].reverse(), [months])
  const searchNorm = search.trim().toLowerCase()
  // Every tab is selectable: pending/prepared for forward transitions, and
  // awarded/skipped so a bulk action can be undone in bulk — an 800-row sweep
  // that could only be reversed one click at a time is not really reversible.
  const isSelectableTab = true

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
  // A re-read can shorten the list under the current page: show the last page there is.
  const page = Math.min(Math.max(1, rawPage), totalPages)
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
      let turnedAway = false
      try {
        const res = await work()
        // The server answered (ok or a returned error): drop a stale connection-lost toast. The repaint in finally covers any refresh it owed.
        noteServerReached()
        if (!res.ok) setActionError(res.error)
        else onSuccess?.()
      } catch (e) {
        const earlier = e instanceof BatchRejected ? e.turnedAway : undefined
        turnedAway = isSignedOutRejection(e) || !!earlier
        // PR B convention: no raw exception text; a static breadcrumb label.
        addBreadcrumbLazy('action.rejected', `awards:${label}`)
        const progress = e instanceof BatchRejected && e.completed > 0
          ? ` (${e.completed} of ${e.requested} already completed)`
          : ''
        setActionError(`${earlier ?? actionFailureText(e, `${verb} failed — check your connection and try again. ${partial}`)}${progress}`)
        // Chunks that committed before ANY rejection (turned away, or a dropped connection whose recovery probe re-reads nothing) must not be sent
        // again: drop the selection and lock those rows. The lock clears when fresh rows arrive (see the effect on `rows`).
        if (progress && e instanceof BatchRejected) {
          setSelected(new Set())
          setDoneKeys(prev => new Set([...prev, ...e.done.map(rowKey)]))
        }
      } finally {
        // Every repaint probes first so a dropped connection cannot hard-reload the page; awaited inside the transition, so the controls stay locked
        // until the refreshed rows land.
        if (turnedAway) { /* signed out or gated: a re-read would leave the page; rows that did commit are locked in doneKeys instead (as they are after any rejection) */ } else await safeRefresh({ startTransition })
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

  function confirmRevert() {
    const target = revertTarget
    setRevertTarget(null)
    if (!target) return
    // Rows can change under the open box (a refresh lands): act only on those still in the current rows with the status the box was opened for
    // and not already done. The server plans from the current status, so a row that moved on would be withdrawn from the wrong state.
    // The award id must be the one the box was opened for: a reverted-then-prepared-again award has a new id under the same key and status.
    const current = new Map(rows.map(r => [rowKey(r), r]))
    const targets = target.rows.flatMap(r => {
      const now = current.get(rowKey(r))
      return now && now.awardId === r.awardId && now.status === target.status && !doneKeys.has(rowKey(now)) ? [now] : []
    })
    if (targets.length === 0) return
    if (target.bulk) handleBulkRevert(targets)
    else if (targets[0].awardId) handleRevert(targets[0].awardId)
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

  const filtersSet = tier !== 'all' || month !== defaultMonth || searchNorm !== '' || overdueOnly || roster !== 'all'
  function clearFilters() {
    setTier('all')
    setMonth(defaultMonth)
    setSearch('')
    setOverdueOnly(false)
    setRoster('all')
  }

  const whoIs = (r: MilestoneAwardRow) => `${r.name} — ${tierLabel(r.milestoneYears)} milestone on ${r.anniversaryDate}`

  // ---- table pieces ----

  const rowCheckbox = (r: MilestoneAwardRow) => {
    const done = doneKeys.has(rowKey(r))
    return (
      <label className={cn(TAP_ICON_MD, 'flex items-center justify-center')}>
        {/* tap-ok: native checkbox — the wrapping <label> above is the 44px square and forwards the tap */}
        <input type="checkbox" checked={selected.has(rowKey(r))} onChange={() => toggleRow(r)} disabled={done}
          title={done ? 'Already done' : undefined}
          aria-label={`Select ${whoIs(r)}`}
          className="size-4 rounded border-input" />
      </label>
    )
  }

  const selectAllBox = (
    <label className={cn(TAP_ICON_MD, 'flex items-center justify-center')}>
      {/* tap-ok: native checkbox — the wrapping <label> above is the 44px square and forwards the tap */}
      <input type="checkbox"
        aria-label={`Select all ${selectableRows.length} ${tab} awards in this filter`}
        title={`Select all ${selectableRows.length} ${tab} awards in this filter`}
        disabled={selectableRows.length === 0}
        checked={allFilteredSelected}
        ref={el => { if (el) el.indeterminate = someFilteredSelected }}
        onChange={toggleSelectAll}
        className="size-4 rounded border-input" />
    </label>
  )

  const nameLink = (r: MilestoneAwardRow) => (
    <Link href={profileHref(r.id)} className={cn(TAP_MD, 'inline-flex min-w-0 items-center break-words font-medium text-link hover:underline md:inline')}>
      {r.name}
    </Link>
  )

  const exitedChip = (r: MilestoneAwardRow) => r.exited && (
    <span title={`Exited ${formatDatePHT(r.exited.date)} — ${exitReasonLabel(r.exited.reason)}`}>
      <StatusChip tone="neutral">Exited <PhtDate ymd={r.exited.date} /></StatusChip>
    </span>
  )

  const overdueChip = (r: MilestoneAwardRow) => {
    if (tab !== 'pending' || !isOverdueMilestone(r, today)) return null
    const days = daysLateMilestone(r.anniversaryDate, today)
    return <StatusChip tone="danger">{`Overdue ${days} ${days === 1 ? 'day' : 'days'}`}</StatusChip>
  }

  /** The row's one main action. Pending: Prepare. Prepared: Mark awarded. Awarded: the certificate (tiers that print one). Skipped: none. */
  function mainAction(r: MilestoneAwardRow): ReactNode {
    const done = doneKeys.has(rowKey(r))
    const disabled = isPending || done
    if (tab === 'pending') {
      return (
        <Button type="button" variant="outline" disabled={disabled} onClick={() => handlePrepare([r], false)}
          aria-label={`Prepare ${r.name}`} className={TAP_MD}>
          Prepare
        </Button>
      )
    }
    if (tab === 'prepared') {
      return (
        <Button type="button" variant="outline" disabled={disabled} onClick={() => handleAward([r], false)}
          aria-label={`Mark awarded ${r.name}`} className={TAP_MD}>
          Mark awarded
        </Button>
      )
    }
    if (tab === 'awarded' && r.awardId && tierAllowsCertificate(r.milestoneYears)) {
      return (
        <Button asChild variant="outline" className={TAP_MD}>
          <a href={certificateHref(r.awardId)} target="_blank" rel="noopener noreferrer" className={cn('inline-flex items-center', TAP_MD)}
            aria-label={`Print certificate for ${r.name} — opens a PDF in a new tab`}>
            <Award aria-hidden="true" /> Print certificate
          </a>
        </Button>
      )
    }
    return null
  }

  function rowMenu(r: MilestoneAwardRow): ReactNode {
    const done = doneKeys.has(rowKey(r))
    const items: RowMenuItem[] = []
    if (tab === 'pending' || tab === 'prepared') items.push({ key: 'skip', label: 'Skip', onSelect: () => handleSkip([r], false) })
    // Reverting is defined for any row that HAS a DB award row (anything already actioned); a pending row has nothing to step back to.
    if (tab !== 'pending' && r.awardId) items.push({ key: 'revert', label: 'Revert', onSelect: () => setRevertTarget({ rows: [r], bulk: false, status: r.status }) })
    return <RowMenu who={r.name} items={items} disabled={isPending || done} />
  }

  const stampCol = (id: 'prepared' | 'awarded' | 'skipped', label: string): RTColumn<MilestoneAwardRow> => ({
    // min-w: a stamp ("who · date" plus a note) needs room to wrap by words, not one word per line.
    id, label, thClassName: 'min-w-48', render: r => <AwardStamp t={r[id]} />,
  })

  const columns: RTColumn<MilestoneAwardRow>[] = [
    ...(isSelectableTab ? [{
      id: 'select',
      label: selectAllBox,
      cardLabel: '',
      thClassName: 'w-10',
      render: (r: MilestoneAwardRow) => rowCheckbox(r),
    } satisfies RTColumn<MilestoneAwardRow>] : []),
    {
      id: 'name',
      label: 'Name',
      card: 'name',
      thClassName: 'min-w-44',
      render: r => (
        <span className="inline-flex flex-wrap items-center gap-2">
          {nameLink(r)}
          {exitedChip(r)}
        </span>
      ),
      // The tick sits inside the card's name, so the phone card keeps its select control.
      cardRender: r => (
        <span className="inline-flex flex-wrap items-center gap-2">
          {isSelectableTab && rowCheckbox(r)}
          {nameLink(r)}
          {exitedChip(r)}
        </span>
      ),
    },
    { id: 'code', label: 'Code', card: 'code', render: r => r.code ?? '—', cardRender: r => r.code },
    { id: 'detachment', label: 'Detachment', render: r => <span className="break-words">{r.detachment}</span> },
    {
      id: 'milestone',
      label: 'Milestone',
      card: 'chip',
      render: r => <StatusChip tone="neutral">{tierLabel(r.milestoneYears)}</StatusChip>,
    },
    {
      id: 'anniversary',
      label: 'Anniversary date',
      card: 'fact',
      render: r => (
        <span className="inline-flex flex-wrap items-center gap-2">
          <PhtDate ymd={r.anniversaryDate} className="tabular-nums" />
          {overdueChip(r)}
        </span>
      ),
      cardRender: r => <>Anniversary <PhtDate ymd={r.anniversaryDate} /></>,
    },
    // The overdue chip on the phone card's front (the table shows it beside the date).
    { id: 'overdue', label: 'Overdue', card: 'chip', tableHidden: true, render: r => overdueChip(r) },
    ...(tab === 'prepared' ? [stampCol('prepared', 'Prepared')] : []),
    ...(tab === 'awarded' ? [stampCol('prepared', 'Prepared'), stampCol('awarded', 'Awarded')] : []),
    ...(tab === 'skipped' ? [stampCol('skipped', 'Skipped')] : []),
    {
      id: 'actions',
      label: 'Action',
      align: 'right',
      card: 'mainAction',
      // Sized to what each tab's row holds: Print certificate + menu, Mark awarded + menu, Prepare + menu, menu only.
      pinEnd: tab === 'awarded' ? '17rem' : tab === 'prepared' ? '16rem' : tab === 'pending' ? '14rem' : '8rem',
      thClassName: 'px-2',
      tdClassName: 'px-2',
      render: r => (
        <div className="flex items-center justify-end gap-2" title={doneKeys.has(rowKey(r)) ? 'Already done' : undefined}>
          {mainAction(r)}
          {rowMenu(r)}
        </div>
      ),
      cardRender: r => mainAction(r),
    },
    { id: 'menu', label: 'Action menu', card: 'menu', tableHidden: true, render: r => rowMenu(r) },
  ]

  const emptyState = filtersSet ? (
    <EmptyState kind="no-match" message="No milestones match these filters." onClearFilters={clearFilters} />
  ) : (
    <EmptyState kind="nothing-yet" message={EMPTY_MESSAGE[tab]} />
  )

  // ---- bulk bar ----

  const bulkCount = selected.size
  const bulkMenuItems: RowMenuItem[] = [
    ...(tab === 'pending' || tab === 'prepared'
      ? [{ key: 'skip', label: `Skip (${bulkCount})`, onSelect: () => handleSkip(selectedRows, true) }]
      : []),
    ...(tab === 'prepared'
      ? [{ key: 'revert', label: `Revert (${bulkCount})`, onSelect: () => setRevertTarget({ rows: selectedRows, bulk: true, status: tab }) }]
      : []),
  ]

  const revertRows = revertTarget?.rows.length ?? 0
  const revertWord = tab === 'awarded' ? 'awarded' : tab === 'skipped' ? 'skipped' : 'prepared'

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div role="group" aria-label="Award status" className="flex flex-wrap gap-2">
          {TAB_META.map(t => (
            <ToggleButton key={t.key} on={tab === t.key} onClick={() => setTab(t.key)}>
              <span>{t.label} ({counts[t.key]})</span>
              {t.key === 'pending' && overduePendingCount > 0 && (
                <span title={`${overduePendingCount} pending milestone${overduePendingCount === 1 ? '' : 's'} past their anniversary date`}>
                  <StatusChip tone="danger">{overduePendingCount} overdue</StatusChip>
                </span>
              )}
            </ToggleButton>
          ))}
        </div>

        <a href={exportHref} download className={cn(buttonVariants({ variant: 'outline' }), 'inline-flex items-center', TAP_MD)}>
          <Download aria-hidden="true" /> Export
        </a>
      </div>

      <Panel>
        <div className="flex flex-wrap items-end gap-4">
          <div className="space-y-1">
            <span id="awards-tier-label" className="text-xs font-medium text-muted-foreground">Tier</span>
            {/* ToggleGroup: one Tab stop for the set, arrow keys move within it. */}
            <ToggleGroup
              type="single" value={String(tier)} onValueChange={v => { if (v) setTier(v === 'all' ? 'all' : Number(v)) }}
              aria-labelledby="awards-tier-label" variant="outline" size="sm" spacing={2} className="flex-wrap">
              <ChipItem value="all" aria-label="All tiers">All</ChipItem>
              {MILESTONE_TIERS.map(t => (
                <ChipItem key={t.years} value={String(t.years)} aria-label={`${t.label} milestones`}>
                  {t.label}
                </ChipItem>
              ))}
            </ToggleGroup>
          </div>

          <div className="space-y-1">
            <label htmlFor="awards-month" className="text-xs font-medium text-muted-foreground">Month</label>
            <select id="awards-month" value={month} onChange={e => setMonth(e.target.value)}
              className={cn('block rounded-md border border-input bg-background px-2 text-base md:text-sm', TAP_SELECT_MD)}>
              <option value="all">All months</option>
              {monthsNewestFirst.map(m => (
                <option key={m} value={m}>{monthTick(m)}</option>
              ))}
            </select>
          </div>

          <div className="min-w-[200px] flex-1 space-y-1">
            <label htmlFor="awards-search" className="text-xs font-medium text-muted-foreground">Search</label>
            <Input id="awards-search" type="text" value={search} onChange={e => setSearch(e.target.value)}
              placeholder="Name, code, or detachment" className={TAP_MD} />
          </div>

          <div className="space-y-1">
            <span id="awards-roster-label" className="text-xs font-medium text-muted-foreground">Roster</span>
            <ToggleGroup
              type="single" value={roster} onValueChange={v => { if (v) setRoster(v as RosterFilter) }}
              aria-labelledby="awards-roster-label" variant="outline" size="sm" spacing={2} className="flex-wrap">
              {ROSTER_META.map(r => (
                <ChipItem key={r.key} value={r.key} title={r.title} aria-label={r.title}>
                  {r.icon}
                  {r.label}
                </ChipItem>
              ))}
            </ToggleGroup>
          </div>

          <div className="space-y-1">
            <span className="text-xs font-medium text-muted-foreground">Chase</span>
            <div>
              <ToggleButton
                on={overdueOnly}
                onClick={() => {
                  const next = !overdueOnly
                  // "Overdue" is only defined for PENDING rows, so switching it on
                  // from any other tab would silently empty the list. Carry the
                  // user to Pending instead of leaving them on a dead end.
                  if (next && tab !== 'pending') setTab('pending')
                  setOverdueOnly(next)
                }}
                title="Show only pending milestones whose anniversary has already passed"
                aria-label="Show only pending milestones whose anniversary has already passed">
                <TriangleAlert aria-hidden="true" />
                Overdue only
              </ToggleButton>
            </div>
          </div>
        </div>
      </Panel>

      <div className="space-y-3">
        {isSelectableTab && selected.size > 0 && (
          <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-card px-4 py-2.5">
            {/* Live region so the running selection count is announced as rows
                are ticked — matches the shared BulkActionBar's treatment. */}
            <span className="text-sm font-semibold text-foreground" role="status" aria-live="polite" aria-atomic="true">
              {selected.size} selected
            </span>
            {/* A note only accompanies a FORWARD transition; revert clears the
                stamp it would have been attached to, so hide it when the only
                available bulk action is Revert. */}
            {tab !== 'awarded' && tab !== 'skipped' && (
              <>
                <label htmlFor="awards-batch-note" className="sr-only">Optional note for this batch</label>
                <Input id="awards-batch-note" type="text" value={note}
                  onChange={e => setNote(e.target.value.slice(0, MAX_NOTE_LEN))}
                  placeholder="Optional note for this batch" maxLength={MAX_NOTE_LEN}
                  className={cn('min-w-[180px] flex-1', TAP_MD)} />
              </>
            )}
            {tab === 'pending' && (
              <Button type="button" size="sm" disabled={isPending} onClick={() => handlePrepare(selectedRows, true)} className={TAP_MD}>
                <ClipboardCheck aria-hidden="true" /> Mark prepared ({selected.size})
              </Button>
            )}
            {tab === 'prepared' && (
              <Button type="button" size="sm" disabled={isPending} onClick={() => handleAward(selectedRows, true)} className={TAP_MD}>
                <Award aria-hidden="true" /> Mark awarded ({selected.size})
              </Button>
            )}
            {(tab === 'awarded' || tab === 'skipped') && (
              <Button type="button" size="sm" variant="outline" disabled={isPending}
                onClick={() => setRevertTarget({ rows: selectedRows, bulk: true, status: tab })} className={TAP_MD}>
                <Undo2 aria-hidden="true" /> Revert ({selected.size})
              </Button>
            )}
            <RowMenu who={`${selected.size} selected`} items={bulkMenuItems} disabled={isPending} />
            <Button type="button" size="sm" variant="ghost" disabled={isPending} onClick={clearSelection} className={TAP_MD}>
              Clear
            </Button>
          </div>
        )}

        {/* role="alert" (the Alert's own) so a failed action is announced, not just painted. */}
        {actionError && (
          <Alert variant="destructive">
            <TriangleAlert aria-hidden="true" />
            <AlertDescription className="break-words text-danger-fg">{actionError}</AlertDescription>
          </Alert>
        )}

        <ConfirmActionDialog
          open={revertTarget !== null}
          onOpenChange={o => { if (!o) setRevertTarget(null) }}
          title={`Revert ${revertTarget?.bulk ? `${revertRows} ` : 'this '}${revertWord} milestone${revertTarget?.bulk && revertRows !== 1 ? 's' : ''}?`}
          description={`${revertOutcome(tab, revertTarget?.bulk ?? false)} ${revertTarget?.bulk ? 'Each one steps back' : 'It steps back'} exactly one state — nothing is deleted beyond the stamp being undone, and you can re-apply the action afterwards.`}
          confirmLabel={revertTarget?.bulk ? `Revert ${revertRows}` : 'Revert'}
          confirmVariant="destructive"
          onConfirm={confirmRevert}
        />

        <ResponsiveTable
          columns={columns}
          rows={pageRows}
          page={page}
          rowKey={rowKey}
          cardVariant="list"
          rowPadClass="py-3"
          // Each stamp column adds its own room, so the pinned Action column never sits over a squeezed stamp.
          tableMinWidth={`${1000 + 200 * (tab === 'awarded' ? 2 : tab === 'pending' ? 0 : 1)}px`}
          cardsHeader={isSelectableTab && selectableRows.length > 0 ? (
            <div className="flex items-center gap-1 px-1 text-sm">
              {selectAllBox}
              <span>Select all {selectableRows.length} in this filter</span>
            </div>
          ) : undefined}
          emptyState={emptyState}
        />

        <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-sm text-muted-foreground">
          <span>{sortedRows.length} total</span>
          <span className="flex items-center gap-2">
            <Button type="button" size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)} className={TAP_MD}>Prev</Button>
            <span>Page {page} / {totalPages}</span>
            <Button type="button" size="sm" variant="outline" disabled={page >= totalPages} onClick={() => setPage(page + 1)} className={TAP_MD}>Next</Button>
          </span>
        </div>
      </div>
    </div>
  )
}
