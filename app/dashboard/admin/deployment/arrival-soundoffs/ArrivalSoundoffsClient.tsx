'use client'

// Client island for the admin Arrival Sound-off Monitor list.
//
// RSC-boundary contract: this component receives ONLY plain data (a serializable
// rows array + plain props). It imports the server action directly
// (voidDeploymentSoundoff) rather than receiving it as a prop: passing a
// function across the Server→Client boundary is the recurring SSR-crash trap
// (CLAUDE.md). The status chip is rendered server-side in page.tsx and handed to
// us as ready-to-render rows. Here we wire the per-row "Record arrival" / "View
// assignment order" / "Remove arrival record" actions, the guard and detachment
// links, bulk selection + the shared bulk bar, and refresh on success.

import { photoHref } from '@/lib/storage/media-href'
import { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { useUrlParams } from '@/lib/use-url-params'
import LostPhotoNote, { type PhotoLostReason } from '@/components/reports/LostPhotoNote'
import {
  resolveArrivalSort,
  ARRIVAL_SORT_SELECT_OPTIONS,
  DEFAULT_ARRIVAL_SORT,
  type ArrivalTableSort,
} from '@/lib/deployment-soundoff/dashboard-filters'
import RecordArrivalModal from '@/components/arrival-soundoff/RecordArrivalModal'
import BulkRecordArrivalModal from '@/components/arrival-soundoff/BulkRecordArrivalModal'
import BulkVoidArrivalModal from '@/components/arrival-soundoff/BulkVoidArrivalModal'
import GuardThumbnail from '@/components/admin/queue-page/GuardThumbnail'
import { BulkSelectionProvider, useBulkSelection } from '@/components/admin/queue-page/BulkSelectionContext'
import type { BulkResult } from '@/components/admin/queue-page/bulk-selection'
import PhotoLightbox from '@/components/PhotoLightbox'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { voidDeploymentSoundoff } from '@/lib/deployment-soundoff/record'
import AoPopup from './AoPopup'
import { ArrivalNewSoundoffsBanner } from './ArrivalNewSoundoffsBanner'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import RowMenu, { type RowMenuItem } from '@/components/admin/list/RowMenu'
import { BulkBar, RowTick, SectionSelectAll, type TickRow } from '@/components/admin/list/bulk'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { TAP_MD, TAP_SELECT_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import PhotoThumb from '@/components/PhotoThumb'
import { actionFailureText } from '@/lib/ui/failure-text'

export type ClientRow = {
  movementId: string
  guardId: string
  guardName: string
  guardCode: string | null
  detachmentId: string | null
  detachmentName: string | null
  shiftLabel: string | null
  /** Effective date, e.g. "Jun 2, 2026". */
  effectiveDateLabel: string
  /** Compact "due → deadline" times, e.g. "7:00 → 9:00 AM". */
  windowLabel: string
  /** True when the obligation is confirmed (not selectable for a bulk relay). */
  isConfirmed: boolean
  /** "Name · Role" of who recorded the satisfying explicit sound-off; null if auto/none. */
  recordedByLabel: string | null
  /** When that sound-off was recorded; null when no explicit recorder. */
  recordedAtLabel: string | null
  /** Whether the derived state is a recorded explicit confirmation we can remove. */
  explicitSoundoffId: string | null
  /** Guard self-file proof from the satisfying explicit sound-off (null when DAR/daily/relayed-without-photo). */
  latitude: number | null
  longitude: number | null
  /** Directly-renderable PUBLIC URL (bucket `photos`); no signing needed. */
  photoUrl: string | null
  /** The photo file was deleted by the old orphan cleanup; show a note, not a broken thumbnail. */
  photoLost: boolean
  photoLostReason?: string | null
  /** Pre-rendered status chip (server component output) injected as a node. */
  statusPill: React.ReactNode
}

type Props = {
  rows: ClientRow[]
  /** Server render time (epoch ms) — anchors the "updated Ns ago" counter. */
  renderedAt: number
  pickedDetachmentId: string | null
  /** Deployment section EDIT (the server actions refuse a view-only admin): false hides Record arrival, Remove arrival record and the bulk selection. */
  canEdit: boolean
}

function guardHref(id: string) {
  return `/dashboard/admin/human-resources/employees/${id}`
}
function detachmentHref(id: string) {
  return `/dashboard/admin/clients/detachments/${id}`
}

const hasProof = (row: ClientRow) => !!row.photoUrl || (row.latitude != null && row.longitude != null)
const recordedBy = (row: ClientRow) =>
  row.recordedByLabel ? `${row.recordedByLabel}${row.recordedAtLabel ? ` · ${row.recordedAtLabel}` : ''}` : null
// The bulk bar sorts a row into one of two kinds: not yet confirmed (can be recorded) or holding an explicit record (can be removed).
const tickKind = (row: ClientRow) => (row.isConfirmed ? 'remove' : 'record')

// Guard self-file proof: a small photo thumbnail (opens PhotoLightbox) + a Google-Maps
// pin. Renders nothing on rows without coordinates or a photo (DAR/daily/relayed-without-photo).
function ArrivalProof({ row }: { row: ClientRow }) {
  const hasCoords = row.latitude != null && row.longitude != null
  if (!row.photoUrl && !hasCoords) return null
  return (
    <div className="flex items-center gap-2">
      {row.photoUrl && row.photoLost && <LostPhotoNote reason={row.photoLostReason as PhotoLostReason} />}
      {row.photoUrl && !row.photoLost && (
        <PhotoLightbox src={photoHref(row.photoUrl) ?? ''} alt="Arrival photo" className="w-8 shrink-0">
          <PhotoThumb
            src={row.photoUrl}
            alt="Arrival photo"
            className="h-8 w-8 rounded object-cover border border-border"
          />
        </PhotoLightbox>
      )}
      {hasCoords && (
        <a
          href={`https://www.google.com/maps?q=${row.latitude},${row.longitude}`}
          target="_blank"
          rel="noopener noreferrer"
          title={`${(row.latitude as number).toFixed(5)}, ${(row.longitude as number).toFixed(5)}`}
          className={cn(TAP_MD, 'inline-flex items-center text-sm text-link hover:underline')}
        >
          Map
        </a>
      )}
    </div>
  )
}

// The selection lives in the shared bulk context (the bar and the ticks read it), so the provider wraps the list.
// Ticks are always on for an editor (as before); a view-only admin gets none, so no bar.
export default function ArrivalSoundoffsClient(props: Props) {
  return (
    <BulkSelectionProvider bulkMode={props.canEdit}>
      <ArrivalMonitor {...props} />
    </BulkSelectionProvider>
  )
}

function ArrivalMonitor({ rows, renderedAt, pickedDetachmentId, canEdit }: Props) {
  const safeRefresh = useSafeRefresh()
  const sp = useSearchParams()
  const { writeParams } = useUrlParams()
  const { selected, setMany, clear } = useBulkSelection()
  const [recordFor, setRecordFor] = useState<{ movementId: string; guardName: string; shiftLabel: string | null } | null>(null)
  const [aoRow, setAoRow] = useState<ClientRow | null>(null)
  const [bulkOpen, setBulkOpen] = useState(false)
  const [bulkVoidOpen, setBulkVoidOpen] = useState(false)
  // The ONE remove dialog of the page: the row it is open for, the typed reason, and its own busy / error state.
  const [removeFor, setRemoveFor] = useState<ClientRow | null>(null)
  const [reason, setReason] = useState('')
  const [removeBusy, setRemoveBusy] = useState(false)
  const [removeError, setRemoveError] = useState<string | null>(null)

  // --- On-demand refresh -----------------------------------------------------
  // Overdue is TIME-derived: no DB write fires when a row crosses its deadline.
  // Rather than poll on a timer (which interrupted edits + selections), the list
  // refreshes ONLY on demand — the manual Refresh button below. The "updated Xs
  // ago" label hints how stale the view is so the officer knows when to refresh.
  const [lastRefreshed, setLastRefreshed] = useState(renderedAt)
  const [mounted, setMounted] = useState(false)
  const [nowTick, setNowTick] = useState(renderedAt)

  useEffect(() => { setMounted(true) }, [])
  // router.refresh() re-renders the page with a fresh renderedAt; re-anchor the counter.
  useEffect(() => { setLastRefreshed(renderedAt) }, [renderedAt])
  // 1s ticker for the "updated Xs ago" label (client-only after mount, no network).
  useEffect(() => {
    const t = setInterval(() => setNowTick(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])

  const agoSec = Math.max(0, Math.round((nowTick - lastRefreshed) / 1000))
  const stale = mounted && agoSec >= 120 // gentle nudge that the view may be dated
  const agoLabel = !mounted
    ? '—'
    : `updated ${agoSec < 60 ? `${agoSec}s` : `${Math.round(agoSec / 60)}m`} ago`

  // --- Sort ------------------------------------------------------------------
  // URL-driven (mirrors the filter bar). The sortable column headers + the
  // dropdown both write `?sort=…`; the page reads it and orders the rows
  // server-side BEFORE paginating, so the chosen order holds across pages.
  const sort = resolveArrivalSort(sp.get('sort'))
  function pushSort(next: ArrivalTableSort) {
    writeParams((params) => {
      // Default (urgency) → drop the param to keep the URL clean. Reset to page 1
      // (the new order changes which rows land on page 1).
      if (next === DEFAULT_ARRIVAL_SORT) params.delete('sort')
      else params.set('sort', next)
      params.delete('page')
    }, { push: true })
  }

  // A row is selectable if it's actionable in EITHER direction: recordable
  // (un-confirmed → bulk Record arrival) or removable (has an explicit record →
  // bulk Remove arrival record). The two are mutually exclusive (a non-voided
  // sound-off makes the row confirmed), so a selection is just a mix of the two kinds.
  const tickRows: TickRow[] = useMemo(
    () => rows.filter((r) => !r.isConfirmed || r.explicitSoundoffId).map((r) => ({ id: r.movementId, kind: tickKind(r) })),
    [rows],
  )
  const allSelectableSelected = tickRows.length > 0 && tickRows.every((t) => selected[t.id] !== undefined)

  // Partition the current selection into the record subset (movement ids) and the
  // remove subset (deployment_soundoff ids) for the two bulk actions.
  const selectedRelayIds = useMemo(
    () => rows.filter((r) => selected[r.movementId] !== undefined && !r.isConfirmed).map((r) => r.movementId),
    [rows, selected],
  )
  const selectedVoidSoundoffIds = useMemo(
    () =>
      rows
        .filter((r) => selected[r.movementId] !== undefined && r.explicitSoundoffId)
        .map((r) => r.explicitSoundoffId as string),
    [rows, selected],
  )

  // The bar counts every ticked id but the actions act on this page's selectable rows: when the page, filter, sort or a
  // row's state changes (confirmed by other proof, or recorded by someone else: record becomes remove), untick what no
  // longer matches by id AND kind so the count matches what the action does.
  useEffect(() => {
    const current = new Map(tickRows.map((t) => [t.id, t.kind]))
    const stale = Object.entries(selected).filter(([id, kind]) => current.get(id) !== kind).map(([id, kind]) => ({ id, kind }))
    if (stale.length > 0) setMany(stale, false)
  }, [tickRows, selected, setMany])

  // Each bulk action only opens its own dialog (the dialogs run the work and report their results); the bar's own run
  // ends at once and keeps the selection, which the dialog clears when it is done.
  const opened: BulkResult = { ok: true, applied: 0, cancelled: true }
  const bulkActions = [
    ...(selectedRelayIds.length > 0 ? [{
      label: `Record arrival (${selectedRelayIds.length})`, tone: 'primary' as const, customConfirm: true,
      onBulk: async (): Promise<BulkResult> => { setBulkOpen(true); return opened },
    }] : []),
    ...(selectedVoidSoundoffIds.length > 0 ? [{
      label: `Remove arrival record (${selectedVoidSoundoffIds.length})`, tone: 'warning' as const, customConfirm: true,
      onBulk: async (): Promise<BulkResult> => { setBulkVoidOpen(true); return opened },
    }] : []),
  ]

  function openRemove(row: ClientRow) {
    setRemoveFor(row)
    setReason('')
    setRemoveError(null)
  }
  function closeRemove() {
    if (removeBusy) return
    setRemoveFor(null)
    setReason('')
    setRemoveError(null)
  }
  async function submitRemove() {
    if (!removeFor?.explicitSoundoffId || removeBusy) return
    const trimmed = reason.trim()
    if (!trimmed) {
      setRemoveError('A reason is required to remove an arrival record.')
      return
    }
    setRemoveBusy(true)
    setRemoveError(null)
    try {
      const res = await voidDeploymentSoundoff({ id: removeFor.explicitSoundoffId, reason: trimmed })
      if ('error' in res && res.error) {
        setRemoveError(res.error)
        return
      }
      setRemoveFor(null)
      setReason('')
      void safeRefresh()
    } catch (e) {
      setRemoveError(actionFailureText(e, 'Something went wrong. Please try again.'))
    } finally {
      setRemoveBusy(false)
    }
  }

  const who = (r: ClientRow) => r.guardName || 'guard'
  const showsRecord = (r: ClientRow) => canEdit && !r.isConfirmed

  // Main action: Record arrival while it can still be recorded; otherwise (confirmed, or the admin can only look) the assignment order.
  function mainAction(r: ClientRow) {
    if (showsRecord(r)) {
      return (
        <Button
          type="button"
          className={TAP_MD}
          aria-label={`Record arrival for ${who(r)}`}
          onClick={() => setRecordFor({ movementId: r.movementId, guardName: r.guardName, shiftLabel: r.shiftLabel })}
        >
          Record arrival
        </Button>
      )
    }
    return (
      <Button type="button" variant="outline" className={TAP_MD} aria-label={`View assignment order for ${who(r)}`} onClick={() => setAoRow(r)}>
        View assignment order
      </Button>
    )
  }
  // The menu is left out when it would only repeat the main action.
  function rowMenu(r: ClientRow) {
    const items: RowMenuItem[] = [{ key: 'ao', label: 'View assignment order', onSelect: () => setAoRow(r) }]
    // Confirmed only by a DAR time-in or daily sound-off: an editor can still record the earlier call time.
    if (canEdit && r.isConfirmed && !r.explicitSoundoffId) items.push({ key: 'record', label: 'Record arrival', onSelect: () => setRecordFor({ movementId: r.movementId, guardName: r.guardName, shiftLabel: r.shiftLabel }) })
    if (canEdit && r.explicitSoundoffId) items.push({ key: 'remove', label: 'Remove arrival record', onSelect: () => openRemove(r) })
    if (items.length === 1 && !showsRecord(r)) return null
    return <RowMenu who={who(r)} items={items} />
  }

  const columns: RTColumn<ClientRow>[] = [
    // The checkboxes only feed the bulk bar, so a view-only admin gets none.
    ...(canEdit ? [{
      id: 'select',
      label: (
        <label className={cn('flex cursor-pointer items-center justify-center', TAP_ICON_MD)}>
          {/* tap-ok: the wrapping <label> above is a real 44x44 box and forwards the
              tap — a native checkbox is a replaced element and cannot grow itself. */}
          <input
            type="checkbox"
            aria-label="Select all eligible rows"
            checked={allSelectableSelected}
            onChange={() => setMany(tickRows, !allSelectableSelected)}
            disabled={tickRows.length === 0}
            className="rounded border-input"
          />
        </label>
      ),
      cardLabel: '',
      thClassName: 'w-10',
      render: (r: ClientRow) => (!r.isConfirmed || r.explicitSoundoffId ? <RowTick id={r.movementId} kind={tickKind(r)} label={who(r)} /> : null),
    } satisfies RTColumn<ClientRow>] : []),
    {
      id: 'guard',
      label: <SortHeaderButton label="Guard" column="name" sort={sort} onSort={pushSort} />,
      cardLabel: 'Guard',
      card: 'name',
      // Wide enough that a four-word name wraps to two lines, not four.
      thClassName: 'min-w-52',
      // The table shows the code above the name; the phone card gets it in its own `code` slot (the next column), so it is not repeated there.
      render: (r) => (
        <div className="flex items-center gap-2">
          <GuardThumbnail id={r.guardId} fullName={r.guardName} size={34} className="shrink-0" />
          <div className="min-w-0">
            {r.guardCode && <div className="font-mono text-xs tabular-nums text-muted-foreground">{r.guardCode}</div>}
            <Link href={guardHref(r.guardId)} className={cn(TAP_MD, 'inline-flex items-center md:inline font-medium text-link hover:underline')}>
              {r.guardName || '—'}
            </Link>
          </div>
        </div>
      ),
      // The tick sits in front of the name on the phone card.
      cardRender: (r) => (
        <span className="inline-flex flex-wrap items-center gap-2">
          {canEdit && (!r.isConfirmed || r.explicitSoundoffId) && <RowTick id={r.movementId} kind={tickKind(r)} label={who(r)} />}
          <Link href={guardHref(r.guardId)} className={cn(TAP_MD, 'inline-flex items-center md:inline font-medium text-link hover:underline')}>
            {r.guardName || '—'}
          </Link>
        </span>
      ),
    },
    {
      id: 'guard_code',
      label: 'Guard code',
      card: 'code',
      tableHidden: true,
      render: (r) => r.guardCode,
    },
    {
      id: 'detachment',
      label: <SortHeaderButton label="Detachment" column="det" sort={sort} onSort={pushSort} />,
      cardLabel: 'Detachment',
      render: (r) =>
        r.detachmentId ? (
          <Link href={detachmentHref(r.detachmentId)} className={cn(TAP_MD, 'inline-flex items-center md:inline text-link hover:underline')}>
            {r.detachmentName ?? '—'}
          </Link>
        ) : (
          <span>{r.detachmentName ?? '—'}</span>
        ),
    },
    {
      id: 'shift',
      label: 'Shift',
      render: (r) => r.shiftLabel ?? '—',
    },
    {
      id: 'window',
      label: 'Arrival window',
      card: 'fact',
      // Each time stays on one line; the range wraps only at the arrow.
      render: (r) => {
        const [from, to] = r.windowLabel.split(' → ')
        return (
          <>
            <div className="tabular-nums">
              {to === undefined ? r.windowLabel : (
                <><span className="whitespace-nowrap">{from}</span> <span className="whitespace-nowrap">→ {to}</span></>
              )}
            </div>
            <div className="whitespace-nowrap text-xs text-muted-foreground">{r.effectiveDateLabel}</div>
          </>
        )
      },
      cardRender: (r) => `${r.windowLabel} · ${r.effectiveDateLabel}`,
    },
    {
      id: 'status',
      label: 'Status',
      card: 'chip',
      render: (r) => r.statusPill,
    },
    {
      id: 'recorded_by',
      label: 'Recorded by',
      render: (r) => recordedBy(r) ?? <span className="text-muted-foreground">—</span>,
      cardRender: (r) => recordedBy(r),
    },
    {
      id: 'proof',
      label: 'Proof',
      render: (r) => (hasProof(r) ? <ArrivalProof row={r} /> : <span className="text-muted-foreground">—</span>),
      cardRender: (r) => (hasProof(r) ? <ArrivalProof row={r} /> : null),
    },
    {
      id: 'actions',
      label: 'Action',
      align: 'right',
      card: 'mainAction',
      pinEnd: canEdit ? '19rem' : '13rem',
      thClassName: 'px-2',
      tdClassName: 'px-2',
      render: (r) => <div className="flex items-center justify-end gap-2">{mainAction(r)}{rowMenu(r)}</div>,
      cardRender: (r) => mainAction(r),
    },
    { id: 'menu', label: 'Action menu', card: 'menu', tableHidden: true, render: (r) => rowMenu(r) },
  ]

  return (
    <>
      <ArrivalNewSoundoffsBanner pickedDetachmentId={pickedDetachmentId} />
      {/* On-demand refresh + sort. The "updated Xs ago" label is gated on
          `mounted` so SSR emits a static '—' and the relative value is computed
          only client-side → no hydration mismatch (and no localized timestamp →
          no #418 timezone trap). No auto-poll: the list refreshes only when the
          officer clicks Refresh. */}
      <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        <span className={stale ? 'text-warning-fg' : undefined}>{agoLabel}</span>
        <Button
          type="button"
          variant="outline"
          onClick={() => { void safeRefresh().then((r) => { if (r === 'refreshed') setLastRefreshed(Date.now()) }) }}
          className={TAP_MD}
        >
          Refresh
        </Button>
        <label className="ml-auto flex items-center gap-2">
          <span>Sort</span>
          <select
            value={sort}
            onChange={(e) => pushSort(e.currentTarget.value as ArrivalTableSort)}
            className={cn(TAP_SELECT_MD, 'rounded-md border border-input bg-background px-2 text-base md:text-sm text-foreground')}
            aria-label="Sort obligations"
          >
            {ARRIVAL_SORT_SELECT_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>{o.label}</option>
            ))}
          </select>
        </label>
      </div>

      <ResponsiveTable
        columns={columns}
        rows={rows}
        rowKey={(r) => r.movementId}
        cardVariant="list"
        rowPadClass="py-3"
        tableMinWidth="1100px"
        cardsHeader={canEdit && tickRows.length > 0 ? <SectionSelectAll rows={tickRows} label="Select all eligible rows on this page" /> : undefined}
        emptyState={<EmptyState kind="nothing-yet" message="No arrival obligations match the current filters." />}
      />

      {/* Bulk bar — appears when ≥1 obligation is ticked. Offers the action(s) that fit the selection: Record arrival for the
          rows still waiting, Remove arrival record for the rows already recorded. Each button counts + acts only on its own subset. */}
      <BulkBar actions={bulkActions} />

      <AoPopup
        open={aoRow !== null}
        onClose={() => setAoRow(null)}
        movementId={aoRow?.movementId ?? ''}
        guardId={aoRow?.guardId ?? ''}
        guardName={aoRow?.guardName ?? ''}
        guardCode={aoRow?.guardCode ?? null}
        detachmentId={aoRow?.detachmentId ?? null}
        detachmentName={aoRow?.detachmentName ?? null}
      />

      <RecordArrivalModal
        open={recordFor !== null}
        onClose={() => setRecordFor(null)}
        movementId={recordFor?.movementId ?? ''}
        guardName={recordFor?.guardName ?? ''}
        defaultShiftLabel={recordFor?.shiftLabel ?? undefined}
        onRecorded={() => { void safeRefresh() }}
      />

      {/* onDone only refreshes + clears — it does NOT close the modal, so a
          PARTIAL failure keeps the modal open with its "N done, M failed" error
          visible. On FULL success each modal closes itself via onClose(). */}
      <BulkRecordArrivalModal
        open={bulkOpen}
        onClose={() => setBulkOpen(false)}
        movementIds={selectedRelayIds}
        onDone={() => {
          clear()
          void safeRefresh()
        }}
      />

      <BulkVoidArrivalModal
        open={bulkVoidOpen}
        onClose={() => setBulkVoidOpen(false)}
        soundoffIds={selectedVoidSoundoffIds}
        onDone={() => {
          clear()
          void safeRefresh()
        }}
      />

      <ConfirmActionDialog
        open={removeFor !== null}
        onOpenChange={(open) => { if (!open) closeRemove() }}
        title="Remove this arrival record?"
        description={`This removes the arrival record for ${removeFor?.guardName || 'this guard'}. They go back to waiting or overdue only if nothing else shows they arrived (a time-in or a daily sound-off still counts). Give a reason so there is a record of why.`}
        confirmLabel="Remove arrival record"
        confirmVariant="destructive"
        pendingLabel="Removing…"
        pending={removeBusy}
        confirmDisabled={!reason.trim()}
        onConfirm={() => { void submitRemove() }}
      >
        <div className="space-y-1">
          <label htmlFor="remove-arrival-reason" className="block text-sm font-medium">Reason for removing</label>
          <Input
            id="remove-arrival-reason"
            type="text"
            value={reason}
            onChange={(e) => setReason(e.currentTarget.value)}
            placeholder="e.g. recorded against wrong guard"
            className={TAP_MD}
            disabled={removeBusy}
            autoFocus
          />
          {removeError && <p role="alert" className="text-sm text-danger-fg">{removeError}</p>}
        </div>
      </ConfirmActionDialog>
    </>
  )
}

// Clickable column-header BUTTON (no <th> — ResponsiveTable provides the cell).
// Toggles A–Z / Z–A for its column; arrow shows live state (▲ asc, ▼ desc, ↕ inactive).
function SortHeaderButton({
  label,
  column,
  sort,
  onSort,
}: {
  label: string
  column: 'name' | 'det'
  sort: ArrivalTableSort
  onSort: (next: ArrivalTableSort) => void
}) {
  const asc = `${column}_asc` as ArrivalTableSort
  const desc = `${column}_desc` as ArrivalTableSort
  const active = sort === asc || sort === desc
  const next = sort === asc ? desc : asc
  const arrow = sort === asc ? '▲' : sort === desc ? '▼' : '↕'
  return (
    <button
      type="button"
      onClick={() => onSort(next)}
      className={cn(TAP_MD, 'inline-flex items-center gap-1 uppercase tracking-wide hover:text-foreground', active ? 'text-foreground' : 'text-muted-foreground')}
      title={`Sort by ${label.toLowerCase()} (${sort === asc ? 'Z–A' : 'A–Z'})`}
      aria-label={`Sort by ${label}`}
    >
      {label}
      <span className={cn('text-xs', active ? 'text-link' : 'text-muted-foreground/50')} aria-hidden>{arrow}</span>
    </button>
  )
}
