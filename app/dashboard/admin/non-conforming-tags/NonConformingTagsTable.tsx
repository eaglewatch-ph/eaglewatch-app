'use client'

// The Non-Conforming Tags list: one ResponsiveTable (list cards below md, a table that scrolls sideways with its actions pinned right from md).
// Two callers: the dashboard (every guard, bulk actions) and the Overview card on a guard's profile (`variant="embedded"`: the same columns as
// half-width cards, a fixed look and not a user switch). The page owns the rows; this owns the writes, their dialogs and the selection.

import { useEffect, useMemo, useRef, useState, useTransition } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { phtDateOf } from '@/lib/datetime/pht'
import { daysLapsed, daysOverdue, isOverdue } from '@/lib/non-conforming-tags'
import {
  resolveNonConformingTag,
  reopenNonConformingTag,
  deleteNonConformingTag,
  resolveNonConformingTagsBulk,
  deleteNonConformingTagsBulk,
} from './actions'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import RowMenu, { type RowMenuItem } from '@/components/admin/list/RowMenu'
import { BulkBar, RowTick, SectionSelectAll, type TickRow } from '@/components/admin/list/bulk'
import { BulkSelectionProvider, useBulkSelection } from '@/components/admin/queue-page/BulkSelectionContext'
import type { BulkResult } from '@/components/admin/queue-page/bulk-selection'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { StatusChip } from '@/components/ui/status-chip'
import { TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh, type TransitionStarter } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

export type TagRow = {
  id: string
  employee_id: string
  employee_name?: string | null
  employee_guard_code?: string | null
  label_text: string
  tag_date: string
  target_date: string | null
  resolved_at: string | null
  resolved_by_name?: string | null
  tagged_by_name: string | null
  blocks_assignment_orders: boolean
}

interface NonConformingTagsTableProps {
  rows: TagRow[]
  showGuardColumn?: boolean
  showBulkActions?: boolean
  /**
   * `page` (default) — the standalone /non-conforming-tags dashboard: every column, a table from `md` up.
   * `embedded` — dropped inside a profile SectionCard: the same columns as half-width cards at every width (a fixed look, not a switch),
   * sorted urgent first.
   */
  variant?: 'page' | 'embedded'
  /**
   * Human-resources edit right (classification axis), computed server-side by
   * the host page via canEditSection and threaded down — never re-derived here.
   * Every write this table can reach (resolve / reopen / delete, single and
   * bulk) pairs requireSectionEdit('human-resources') server-side, so hiding
   * them is a server-backed deny, not a UI-only one.
   * Defaults to false so an unthreaded caller fails CLOSED.
   */
  canEdit?: boolean
  /** Server render instant (Date.now()), threaded so isOverdue/daysLapsed
   *  compute the same result during SSR and hydration — reading the device
   *  clock here would risk a hydration mismatch (#418) on a guard whose
   *  phone clock is skewed. */
  nowMs: number
  /** The tag read failed: show a Retry alert, never an empty list (an empty card tells HR the guard has no tags). */
  loadFailed?: boolean
  /** Shown when there are no rows and no filter is narrowing the list ("nothing yet"). */
  emptyMessage?: string
  /** Set when a filter is narrowing the list: an empty result then reads "no match" and offers Clear filters, which goes here. */
  clearFiltersHref?: string
}

type SortKey = 'priority' | 'days_open' | 'tag_date' | 'target_date'
type SortDir = 'asc' | 'desc'

const TICK_KIND = 'tag'
// What the bar gets back once its action has run (a resolve: after the refresh landed; a delete: at once, its dialog takes over). It keeps the
// selection: the table clears it itself once the refreshed rows land.
const OPENED: BulkResult = { ok: true, applied: 0, cancelled: true }

// Urgency rank for the `priority` sort — the embedded card's default, so a
// guard's overdue tags surface above a newer-but-fine one instead of sinking
// under it. Ties break on longest-open first in either direction.
function urgencyRank(row: TagRow, now: Date): number {
  if (row.resolved_at) return 2
  return isOverdue(row, now) ? 0 : 1
}

// A tag still open counts to today; a resolved one stops counting on the day it was resolved, so its number stays what it was.
function daysOpen(row: TagRow, now: Date): number {
  return daysLapsed(row.tag_date, row.resolved_at ? new Date(row.resolved_at) : now)
}

function fmtDate(iso: string | null): string {
  if (!iso) return '—'
  const dateOnly = iso.length > 10 ? iso.slice(0, 10) : iso
  const d = new Date(dateOnly + 'T12:00:00Z')
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
}

const GUARD_HREF = (id: string) => `/dashboard/admin/human-resources/employees/${id}`
const TAG_HREF = (id: string) => `/dashboard/admin/non-conforming-tags/${id}`

/** Open / Overdue · Nd / Resolved. Overdue counts from the target date, not the tag date. */
export function TagStatusChip({ row, now }: { row: TagRow; now: Date }) {
  if (row.resolved_at) return <StatusChip tone="success">Resolved</StatusChip>
  if (isOverdue(row, now)) return <StatusChip tone="danger">{`Overdue · ${daysOverdue(row.target_date, now)}d`}</StatusChip>
  return <StatusChip tone="warning">Open</StatusChip>
}

function StopsAoChip({ stops }: { stops: boolean }) {
  return stops ? <StatusChip tone="danger">Yes</StatusChip> : <StatusChip tone="neutral">No</StatusChip>
}

export default function NonConformingTagsTable(props: NonConformingTagsTableProps) {
  if (props.loadFailed) return <LoadFailedAlert what={props.variant === 'embedded' ? "this guard's non-conforming tags" : 'the non-conforming tags'} />
  // Selection exists only to feed the bulk bar, so a read-only viewer gets neither.
  const bulkEnabled = !!props.showBulkActions && !!props.canEdit
  return (
    <BulkSelectionProvider bulkMode={bulkEnabled}>
      <TagList {...props} bulkEnabled={bulkEnabled} />
    </BulkSelectionProvider>
  )
}

function TagList({
  rows,
  showGuardColumn = false,
  variant = 'page',
  canEdit = false,
  nowMs,
  emptyMessage,
  clearFiltersHref,
  bulkEnabled,
}: NonConformingTagsTableProps & { bulkEnabled: boolean }) {
  // Memoised on the server-seeded nowMs so sortedRows can list it as a dep.
  const now = useMemo(() => new Date(nowMs), [nowMs])
  const embedded = variant === 'embedded'
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const { selected, setMany } = useBulkSelection()
  // Ids of a bulk write that went through but whose refresh has not been issued yet. Another action's refresh can supersede the bulk call's
  // (single-flight, and it cancels the armed retry, so onRefreshed never runs): fresh rows then drop these and any id that no longer exists
  // from the selection, so deleted tags are never left selectable for a resubmit.
  const landedIds = useRef<Set<string>>(new Set())
  const selectedRef = useRef(selected)
  selectedRef.current = selected
  const [sortKey, setSortKey] = useState<SortKey>(embedded ? 'priority' : 'tag_date')
  const [sortDir, setSortDir] = useState<SortDir>('desc')
  const [isPending, startTransition] = useTransition()
  const [errMsg, setErrMsg] = useState<string | null>(null)
  // Each delete dialog owns its transition (the page-wide `isPending` above also drives
  // Resolve/Reopen — sharing it would open the dialog already "Deleting…"). The bulk target is
  // its own state with a separate `open` flag so the count in the title survives the close animation.
  const [deleteId, setDeleteId] = useState<string | null>(null)
  const [isDeleting, startDelete] = useTransition()
  const [bulkIds, setBulkIds] = useState<string[]>([])
  const [bulkOpen, setBulkOpen] = useState(false)
  const [isBulkDeleting, startBulkDelete] = useTransition()

  function toggleSort(key: SortKey) {
    if (sortKey === key) {
      setSortDir(sortDir === 'asc' ? 'desc' : 'asc')
    } else {
      setSortKey(key)
      setSortDir('desc')
    }
  }

  const sortedRows = useMemo(() => {
    const copy = [...rows]
    copy.sort((a, b) => {
      let av: number | string = ''
      let bv: number | string = ''
      if (sortKey === 'priority') {
        const ra = urgencyRank(a, now)
        const rb = urgencyRank(b, now)
        if (ra !== rb) return sortDir === 'desc' ? ra - rb : rb - ra
        return daysOpen(b, now) - daysOpen(a, now)
      }
      if (sortKey === 'days_open') {
        av = daysOpen(a, now)
        bv = daysOpen(b, now)
      } else if (sortKey === 'tag_date') {
        av = a.tag_date ?? ''
        bv = b.tag_date ?? ''
      } else if (sortKey === 'target_date') {
        // null target dates sort last
        av = a.target_date ?? '￿'
        bv = b.target_date ?? '￿'
      }
      if (av < bv) return sortDir === 'asc' ? -1 : 1
      if (av > bv) return sortDir === 'asc' ? 1 : -1
      return 0
    })
    return copy
  }, [rows, sortKey, sortDir, now])

  // Fresh rows: untick what is gone (deleted here or elsewhere) or just landed in a bulk write.
  useEffect(() => {
    const gone = landedIds.current
    landedIds.current = new Set()
    const present = new Set(rows.map((r) => r.id))
    const stale = Object.keys(selectedRef.current).filter((id) => !present.has(id) || gone.has(id))
    if (stale.length > 0) setMany(stale.map((id) => ({ id, kind: TICK_KIND })), false)
  }, [rows, setMany])

  // Settles the bulk resolve's promise once the transition (call + refresh) is over: isPending only changes on a render that has committed.
  const bulkDone = useRef<(() => void) | null>(null)
  useEffect(() => {
    if (isPending || !bulkDone.current) return
    bulkDone.current()
    bulkDone.current = null
  }, [isPending])

  const tickRows: TickRow[] = useMemo(() => sortedRows.map((r) => ({ id: r.id, kind: TICK_KIND })), [sortedRows])
  const allSelected = tickRows.length > 0 && tickRows.every((t) => selected[t.id] !== undefined)
  const someSelected = !allSelected && tickRows.some((t) => selected[t.id] !== undefined)
  const selectedIds = Object.keys(selected)

  // Awaited inside the caller's transition: the bulk bar (shown only while a selection exists) stays mounted — with its error line, and the toast's
  // Retry — through the probe; the submitted tags leave the selection when the refresh is issued (rows picked meanwhile stay selected).
  async function clearAfter(ids: string[], startTx: TransitionStarter) {
    for (const id of ids) landedIds.current.add(id)
    await safeRefresh({
      startTransition: startTx,
      onRefreshed: () => setMany(ids.map((id) => ({ id, kind: TICK_KIND })), false),
    })
  }

  // None of these actions revalidatePath() any more. A call that REJECTS (network drop,
  // deploy) may have landed with only the response lost: say so briefly and repaint once so
  // the table shows the truth. The selection is kept (we cannot tell what landed), so a bulk
  // retry is one click. Returns null when it rejected (or the action redirected: navigation is
  // already under way, so no message and no repaint). `toastOnReject` mirrors the message into a
  // toast for the delete dialogs, whose own surface has closed by the time the call settles.
  // Every caller runs inside a transition that locks the controls (the bulk bar's buttons stay disabled while the page-wide `isPending` holds, i.e. until a resolve's
  // refreshed rows have committed; Delete Selected is also refused while any resolve is pending), so the recovery refresh is awaited here (through the
  // probe: a refresh whose own request fails would hard-reload the page). A RETURNED error revalidated nothing: when a
  // rejected call earlier left a refresh owed, it runs now.
  async function settle<T>(call: () => Promise<T>, verb: string, toastOnReject = false): Promise<T | null> {
    try {
      const r = await call()
      const owed = noteServerReached()
      if (owed && r && typeof r === 'object' && 'error' in r) await safeRefresh()
      return r
    } catch (e) {
      if (isNextRedirect(e)) return null
      addBreadcrumbLazy('action.rejected', 'nc-tags:action')
      const msg = actionFailureText(e, `${verb} failed — check your connection and try again.`)
      setErrMsg(msg)
      if (toastOnReject) toast.error(msg)
      if (!isSignedOutRejection(e)) await safeRefresh()
      return null
    }
  }

  function onResolve(id: string) {
    setErrMsg(null)
    startTransition(async () => {
      const r = await settle(() => resolveNonConformingTag(id), 'Resolve')
      if (!r) return
      if ('error' in r) setErrMsg(r.error)
      else await safeRefresh({ startTransition }) // awaited: the row stays locked until the refreshed rows land
    })
  }

  function onReopen(id: string) {
    setErrMsg(null)
    startTransition(async () => {
      const r = await settle(() => reopenNonConformingTag(id), 'Reopen')
      if (!r) return
      if ('error' in r) setErrMsg(r.error)
      else await safeRefresh({ startTransition })
    })
  }

  function onDelete(id: string) {
    setErrMsg(null)
    setDeleteId(id)
  }

  function runDelete() {
    const id = deleteId
    if (!id) return
    startDelete(async () => {
      try {
        const r = await settle(() => deleteNonConformingTag(id), 'Delete', true)
        if (!r) return
        if ('error' in r) {
          setErrMsg(r.error)
          toast.error(r.error)
        } else {
          toast.success('Tag deleted')
          await safeRefresh({ startTransition: startDelete }) // before the dialog closes (finally): it stays locked through the probe
        }
      } finally {
        setDeleteId(null)
      }
    })
  }

  // The promise handed to the bar settles from the effect above once `isPending` is false again (the call returned AND the refreshed rows
  // committed), not when this callback returns: the bar stays busy for the whole run. The buttons are also locked by `locked: isPending` below.
  function onBulkResolve(ids: string[]): Promise<void> {
    if (ids.length === 0 || isPending) return Promise.resolve()
    setErrMsg(null)
    return new Promise<void>((done) => {
      bulkDone.current = done
      startTransition(async () => {
        const r = await settle(() => resolveNonConformingTagsBulk(ids), 'Bulk resolve')
        if (!r) return
        if ('error' in r) setErrMsg(r.error)
        else await clearAfter(ids, startTransition)
      })
    })
  }

  function onBulkDelete(ids: string[]) {
    if (ids.length === 0 || isPending) return
    setErrMsg(null)
    setBulkIds(ids) // captured at click time: the dialog count and the call use this same array
    setBulkOpen(true)
  }

  function runBulkDelete() {
    const ids = bulkIds
    if (ids.length === 0) return
    startBulkDelete(async () => {
      try {
        const r = await settle(() => deleteNonConformingTagsBulk(ids), 'Bulk delete', true)
        if (!r) return
        if ('error' in r) {
          setErrMsg(r.error)
          toast.error(r.error)
          return
        }
        // Report what the server actually removed, not what was asked for (RLS can filter rows out).
        const n = ids.length
        if (r.affected === 0) toast.info('Nothing was deleted — the selected tags were not removed')
        else if (r.affected < n) toast.warning(`Deleted ${r.affected} of ${n} tags — ${n - r.affected} could not be deleted`)
        else toast.success(`Deleted ${r.affected} tag${r.affected === 1 ? '' : 's'}`)
        // Everything went: clear the selection. Partial / nothing: keep it (the tags that could not be
        // deleted stay selected) and just repaint so the ones that did go disappear.
        if (r.affected === n) await clearAfter(ids, startBulkDelete)
        else await safeRefresh({ startTransition: startBulkDelete })
      } finally {
        setBulkOpen(false)
      }
    })
  }

  const bulkActions = [
    {
      label: 'Resolve Selected', tone: 'primary' as const, locked: isPending,
      onBulk: async (): Promise<BulkResult> => { await onBulkResolve(selectedIds); return OPENED },
    },
    {
      label: 'Delete Selected', tone: 'warning' as const, customConfirm: true, locked: isPending,
      onBulk: async (): Promise<BulkResult> => { onBulkDelete(selectedIds); return OPENED },
    },
  ]

  const who = (r: TagRow) => (showGuardColumn && r.employee_name ? `${r.employee_name}, ${r.label_text}` : r.label_text)

  // Main action: Resolve / Reopen (one tap, reversible). A viewer who cannot edit gets a link to the tag instead.
  function mainAction(r: TagRow) {
    if (!canEdit) {
      return (
        <Button asChild variant="outline" className={TAP_MD}>
          {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
          <Link href={TAG_HREF(r.id)} aria-label={`View ${who(r)}`}>View</Link>
        </Button>
      )
    }
    return r.resolved_at ? (
      <Button type="button" variant="outline" disabled={isPending} aria-label={`Reopen ${who(r)}`} className={TAP_MD} onClick={() => onReopen(r.id)}>
        Reopen
      </Button>
    ) : (
      <Button type="button" disabled={isPending} aria-label={`Resolve ${who(r)}`} className={TAP_MD} onClick={() => onResolve(r.id)}>
        Resolve
      </Button>
    )
  }
  function rowMenu(r: TagRow) {
    if (!canEdit) return null
    const items: RowMenuItem[] = [
      { key: 'edit', label: 'Edit', href: TAG_HREF(r.id) },
      { key: 'delete', label: 'Delete', onSelect: () => onDelete(r.id) },
    ]
    return <RowMenu who={who(r)} items={items} disabled={isPending} />
  }

  const sortHeader = (label: string, key: SortKey) => (
    <SortHeaderButton label={label} active={sortKey === key} dir={sortDir} onSort={() => toggleSort(key)} />
  )

  const guardCol: RTColumn<TagRow>[] = showGuardColumn
    ? [{
        id: 'guard',
        label: 'Guard',
        card: 'name',
        thClassName: 'min-w-44',
        // The table shows the code above the name (as the Sound-Off Monitor); the phone card gets it in its own `code` slot (the next column).
        render: (r) => (
          <div className="min-w-0">
            {r.employee_guard_code && <div className="font-mono text-xs tabular-nums text-muted-foreground">{r.employee_guard_code}</div>}
            <Link href={GUARD_HREF(r.employee_id)} className={cn(TAP_MD, 'inline-flex items-center md:inline font-medium text-link hover:underline')}>
              {r.employee_name ?? '—'}
            </Link>
          </div>
        ),
        cardRender: (r) => (
          <span className="inline-flex flex-wrap items-center gap-2">
            {bulkEnabled && <RowTick id={r.id} kind={TICK_KIND} label={who(r)} />}
            <Link href={GUARD_HREF(r.employee_id)} className={cn(TAP_MD, 'inline-flex items-center md:inline font-medium text-link hover:underline')}>
              {r.employee_name ?? '—'}
            </Link>
          </span>
        ),
      }, {
        id: 'guard_code',
        label: 'Guard code',
        card: 'code',
        tableHidden: true,
        render: (r) => r.employee_guard_code,
      }]
    : []

  const columns: RTColumn<TagRow>[] = [
    // The checkboxes only feed the bulk bar, so a viewer who cannot edit gets none.
    ...(bulkEnabled ? [{
      id: 'select',
      label: (
        <label className={cn('flex cursor-pointer items-center justify-center', TAP_ICON_MD)}>
          {/* tap-ok: the wrapping <label> above is a real 44x44 box and forwards the tap — a native checkbox cannot grow itself. */}
          <input
            type="checkbox"
            aria-label="Select all tags"
            ref={(el) => { if (el) el.indeterminate = someSelected }}
            checked={allSelected}
            onChange={() => setMany(tickRows, !allSelected)}
            disabled={tickRows.length === 0}
            className="rounded border-input"
          />
        </label>
      ),
      cardLabel: '',
      thClassName: 'w-10',
      render: (r: TagRow) => <RowTick id={r.id} kind={TICK_KIND} label={who(r)} />,
    } satisfies RTColumn<TagRow>] : []),
    ...guardCol,
    {
      id: 'tag',
      label: 'Non-conforming tag',
      // On the dashboard the guard is the name and the tag rides in the target-date line; on a guard's own card the tag is the name.
      ...(showGuardColumn ? { cardLabel: '' } : { card: 'name' as const }),
      thClassName: 'min-w-44',
      render: (r) => <span className="font-medium">{r.label_text}</span>,
      cardRender: (r) => (showGuardColumn ? null : (
        <span className="inline-flex flex-wrap items-center gap-2">
          {bulkEnabled && <RowTick id={r.id} kind={TICK_KIND} label={who(r)} />}
          {r.label_text}
        </span>
      )),
    },
    {
      id: 'status',
      label: 'Status',
      card: 'chip',
      tableHidden: true,
      render: (r) => <TagStatusChip row={r} now={now} />,
    },
    {
      id: 'days_open',
      label: sortHeader('Days open', 'days_open'),
      cardLabel: 'Days open',
      // The number stays for a resolved tag; the Resolved chip sits beside it.
      render: (r) => (
        <span className="inline-flex items-center gap-2 whitespace-nowrap">
          <span className="tabular-nums">{daysOpen(r, now)}</span>
          <TagStatusChip row={r} now={now} />
        </span>
      ),
      cardRender: (r) => daysOpen(r, now),
    },
    {
      id: 'added_on',
      label: sortHeader('Added on', 'tag_date'),
      cardLabel: 'Added on',
      render: (r) => <span className="whitespace-nowrap">{fmtDate(r.tag_date)}</span>,
    },
    {
      id: 'target',
      label: sortHeader('Target date', 'target_date'),
      cardLabel: 'Target date',
      card: 'fact',
      render: (r) => <span className="whitespace-nowrap">{fmtDate(r.target_date)}</span>,
      cardRender: (r) => (
        <>
          {showGuardColumn && <span className="font-medium text-foreground">{r.label_text} · </span>}
          {r.target_date ? `Target date ${fmtDate(r.target_date)}` : 'No target date'}
        </>
      ),
    },
    {
      id: 'resolved',
      label: 'Resolved',
      render: (r) => <span className="whitespace-nowrap">{r.resolved_at ? fmtDate(phtDateOf(r.resolved_at)) : '—'}</span>,
    },
    {
      id: 'added_by',
      label: 'Added by',
      render: (r) => r.tagged_by_name ?? '—',
    },
    {
      id: 'stops_ao',
      label: 'Stops assignment orders',
      render: (r) => <StopsAoChip stops={r.blocks_assignment_orders} />,
    },
    {
      id: 'actions',
      label: 'Action',
      align: 'right',
      card: 'mainAction',
      pinEnd: canEdit ? '15rem' : '8rem',
      thClassName: 'px-2',
      tdClassName: 'px-2',
      render: (r) => <div className="flex items-center justify-end gap-2">{mainAction(r)}{rowMenu(r)}</div>,
      cardRender: (r) => mainAction(r),
    },
    { id: 'menu', label: 'Action menu', card: 'menu', tableHidden: true, render: (r) => rowMenu(r) },
  ]

  const emptyState = clearFiltersHref ? (
    <EmptyState kind="no-match" message="No tags match these filters." onClearFilters={() => router.push(clearFiltersHref)} />
  ) : (
    <EmptyState kind="nothing-yet" message={emptyMessage ?? 'No non-conforming tags on file.'} />
  )

  return (
    <div className="space-y-3">
      {errMsg && (
        <Alert variant="destructive">
          <AlertDescription className="break-words text-danger-fg">{errMsg}</AlertDescription>
        </Alert>
      )}

      <ConfirmActionDialog
        open={deleteId !== null}
        onOpenChange={(o) => { if (!o) setDeleteId(null) }}
        title="Delete this non-conforming tag?"
        description="This cannot be undone."
        confirmLabel="Delete"
        confirmVariant="destructive"
        pendingLabel="Deleting…"
        pending={isDeleting}
        onConfirm={runDelete}
      />
      <ConfirmActionDialog
        open={bulkOpen}
        onOpenChange={setBulkOpen}
        title={`Delete ${bulkIds.length} tag(s)?`}
        description="This cannot be undone."
        confirmLabel="Delete"
        confirmVariant="destructive"
        pendingLabel="Deleting…"
        pending={isBulkDeleting}
        onConfirm={runBulkDelete}
      />

      <ResponsiveTable
        columns={columns}
        rows={sortedRows}
        rowKey={(r) => r.id}
        cardVariant="list"
        // A guard's own card is half-width: list cards at every width. The dashboard switches at md like every other restyled list.
        view={embedded ? 'cards' : undefined}
        rowPadClass="py-3"
        tableMinWidth="1100px"
        cardsHeader={bulkEnabled && tickRows.length > 0 ? <SectionSelectAll rows={tickRows} label="Select all tags on this page" /> : undefined}
        emptyState={emptyState}
      />

      <BulkBar actions={bulkActions} />
    </div>
  )
}

// Clickable column-header BUTTON (no <th> — ResponsiveTable provides the cell). The arrow shows the live state.
function SortHeaderButton({ label, active, dir, onSort }: { label: string; active: boolean; dir: SortDir; onSort: () => void }) {
  const arrow = active ? (dir === 'asc' ? '▲' : '▼') : '↕'
  return (
    <button
      type="button"
      onClick={onSort}
      className={cn(TAP_MD, 'inline-flex items-center gap-1 uppercase tracking-wide hover:text-foreground', active ? 'text-foreground' : 'text-muted-foreground')}
      aria-label={`Sort by ${label}`}
    >
      {label}
      <span className={cn('text-xs', active ? 'text-link' : 'text-muted-foreground/50')} aria-hidden>{arrow}</span>
    </button>
  )
}
