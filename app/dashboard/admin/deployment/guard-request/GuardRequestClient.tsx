'use client'

// app/dashboard/admin/deployment/guard-request/GuardRequestClient.tsx
//
// The Guard Requests list (Queue and All tabs): the metric tiles, the filters, then one Panel per status (Pending, Flagged, Approved, Cancelled), each a
// ResponsiveTable (phone cards + a table with Status and the actions pinned right) and its server pager. Same pattern as the Accessibility lists:
// every column shows, there is no column picker, saved view or Cards / Table switch, and there are no swipe or keyboard shortcuts.
// The page heading, tabs and per-section load alerts belong to page.tsx. This file owns every dialog and server call; the rows only ask.
// A row action reports its outcome ONCE (the row runner's toast); a bulk action reports it once on the bulk bar.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import BulkSelectToggle from '@/components/admin/queue-page/BulkSelectToggle'
import { BulkSelectionProvider, useBulkSelection } from '@/components/admin/queue-page/BulkSelectionContext'
import PaginationFooter from '@/components/admin/queue-page/PaginationFooter'
import SLAMetricStrip from '@/components/admin/queue-page/SLAMetricStrip'
import { bulkSelectionIds, type BulkResult, type BulkSelection } from '@/components/admin/queue-page/bulk-selection'
import type { MetricCardSpec, StatusTaxonomyEntry } from '@/components/admin/queue-page/types'
import ResponsiveTable from '@/components/cards/responsive-table'
import MobileSort from '@/components/tables/MobileSortSelect'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { BackToTop } from '@/components/ui/BackToTop'
import { EmptyState } from '@/components/ui/empty-state'
import { Textarea } from '@/components/ui/textarea'
import { BulkBar } from '@/components/admin/list/bulk'
import { FilterRow, SELECT_CLASS } from '@/components/admin/list/FilterRow'
import SectionPanel from '@/components/admin/list/SectionPanel'
import { useRowRunner, type RowActionResult } from '@/components/admin/list/use-row-runner'
import { announceFollowUp, announceConfirmedRestore, useStoreClosedPrompt } from '@/components/movements/StoreClosedRevertDialog'
import { parseSort, type SortState } from '@/lib/queue-page/sort'
import { useUrlParams } from '@/lib/use-url-params'
import { REQUEST_TYPE_LABEL } from '@/lib/guard-requests/types'
import { requestTransitionLabel } from '@/lib/guard-requests/row-actions-items'
import type { RequestTransitionTarget as Target } from '@/lib/guard-requests/use-request-status-dispatch'
import { runRevertReassign } from '@/lib/guard-requests/revert-reassign-announce'
import { SNAPSHOT_MISSING_MESSAGE, type ApprovalSnapshot } from '@/lib/guard-requests/approval-snapshot'
import { cancelRequest, unapproveRequest } from '@/lib/guard-requests/actions'
import { noteServerReached } from '@/lib/ui/safe-refresh'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { toast } from 'sonner'
import { approveRequest, flagRequest, unflagRequest, bulkTransitionRequests } from './actions'
import GuardRequestExpandedPanel from './GuardRequestExpandedPanel'
import {
  GUARD_REQUEST_SORT_OPTIONS,
  detailsId,
  guardRequestColumnsFor,
  requestTicks,
  type GuardRequestQueueRow,
} from './guard-request-config'
import type { RequestActionsApi } from './GuardRequestRowActions'

// Matches the suffix-form URL params the page reads.
const STATUS_PAGE_PARAM: Record<GuardRequestQueueRow['status'], string> = {
  pending: 'pending_page',
  flagged: 'flagged_page',
  approved: 'approved_page',
  cancelled: 'cancelled_page',
}
const PAGE_PARAMS = Object.values(STATUS_PAGE_PARAM)
const FILTER_KEYS = ['q', 'type', 'det'] as const
const PER_PAGE_OPTIONS = [5, 10, 25, 50, 100]
const TYPE_OPTIONS = (['vacation_leave', 'swap_day_off', 'consecutive_day_off', 'transfer'] as const).map((id) => ({ id, label: REQUEST_TYPE_LABEL[id] }))

type SectionPayload = {
  taxonomy: StatusTaxonomyEntry
  rows: GuardRequestQueueRow[]
  totalRows: number
  /** The section's read failed: it shows no rows and no count (page.tsx shows the alert), never an empty list. */
  loadFailed?: boolean
  page: number
  perPage: number
}

type Props = {
  sections: SectionPayload[]
  metrics: MetricCardSpec[]
  initialQ: string
  initialType: string | null
  initialDetachment: string | null
  perPage: number
  sortRaw: string | null
  /** Whether the viewer can edit the deployment section (classification axis). Computed once in page.tsx via canEditSection — never re-derived here.
   *  Optional + defaulted false so a missing prop fails closed. */
  canEdit?: boolean
  /** Whether the viewer can open the HR profile (the guard's name links there only then). Optional + defaulted false: a missing prop shows plain names. */
  canViewEmployees?: boolean
}

/** The words of the reason question per transition: title, what it does, the confirm button, and whether the reason is required.
 *  `from` is the status the request(s) leave (a bulk cancel passes 'approved' when any ticked row is approved, 'unknown' when a ticked row is not among the loaded rows and none is known approved); `count` > 1 words it for several;
 *  `bulk` = asked from the bulk bar, whose Return to Pending reaches flagged requests only. */
function askCopy(to: Target, from: string, count = 1, bulk = false): { title: string; description: string; confirm: string; required: boolean; destructive: boolean; noun: string } {
  const many = count > 1
  const titled = (base: string) => (many ? `${base}: ${count} requests` : base)
  if (to === 'flagged') {
    return { title: titled('Send back for changes'), description: 'The supervisor who filed it sees your reason and can fix the request and send it again.', confirm: 'Send back for changes', required: true, destructive: false, noun: 'Reason (the supervisor sees this)' }
  }
  if (to === 'cancelled') {
    const undo = 'the guard goes back on duty, or keeps a status or store set after this request (a still-approved day-off or vacation that covers today, a newer transfer, or a later Movements-page entry). If the start date has passed, the started movement record will be deleted.'
    return {
      title: many ? `Cancel ${count} requests` : 'Cancel this request', required: false, destructive: true, noun: 'Reason (optional)', confirm: many ? 'Cancel requests' : 'Cancel request',
      description: from === 'approved' || (from === 'unknown' && many)
        ? (many ? `This will undo the approval of every approved request selected; for each, ${undo} The others are closed and cannot be reopened.` : `This will undo the approval; ${undo}`)
        : from === 'unknown'
          ? `If this request is approved, the approval will be undone; ${undo} Either way the request is closed and cannot be reopened.`
          : (many ? 'The requests are closed and cannot be reopened.' : 'The request is closed and cannot be reopened.'),
    }
  }
  return {
    title: titled('Return to Pending'), required: false, destructive: false, noun: 'Reason (optional)', confirm: 'Return to Pending',
    description: from === 'approved'
      ? "This will undo your approval and put the request back in the queue for review. If the overnight job has started the movement, it'll be deleted and the guard goes back on duty, or keeps a status or store set after this request (a still-approved day-off or vacation that covers today, a newer transfer, or a later Movements-page entry). Use this if you approved by mistake."
      : bulk
        ? 'Puts the flagged requests back in the queue for review without waiting for the supervisor to send them again. Flagged requests only: any other selected request will show as failed.'
        : 'Puts the request back in the queue for review without waiting for the supervisor to send it again.',
  }
}

/** One open reason question: a row's, or the bulk bar's. `done` tells a close after Confirm from a dismissal. */
type Ask = { to: Target; from: string; count: number; bulk: boolean; done: { v: boolean }; go: (reason?: string) => void; dismiss: () => void }

/** A row whose own write is running leaves the bulk selection, and a tick put on it meanwhile is dropped again: a stale tick would ride along in a
 *  later bulk run (a request already cancelled on its own turns the whole run into a partial failure). Lives inside the selection provider. */
function DropBusyFromSelection({ busy }: { busy: Record<string, string> }) {
  const { selected, setMany } = useBulkSelection()
  useEffect(() => {
    const stale = Object.keys(busy).filter((id) => Object.hasOwn(selected, id))
    if (stale.length > 0) setMany(stale.map((id) => ({ id, kind: '' })), false)
  }, [busy, selected, setMany])
  return null
}

export default function GuardRequestClient(props: Props) {
  const canEdit = props.canEdit ?? false
  const { sections } = props
  const sort: SortState = parseSort(props.sortRaw)
  const { writeParams, hrefWith } = useUrlParams()
  const { busy, run, safeRefresh } = useRowRunner('guard-request:action')
  const searchReset = useRef<(() => void) | null>(null)
  const [bulkMode, setBulkMode] = useState(false)
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const [ask, setAsk] = useState<Ask | null>(null)
  const [reasonText, setReasonText] = useState('')

  // Every filter or sort change restarts every section at page 1 (page 3 of the old order is not page 3 of the new one). Writes go through the
  // pending-aware writer: useSearchParams lags a pending navigation.
  const write = useCallback((edit: (sp: URLSearchParams) => void) => {
    writeParams((sp) => { edit(sp); for (const k of PAGE_PARAMS) sp.delete(k) }, { push: true })
  }, [writeParams])
  const setParam = useCallback((key: string, value: string | null) => write((sp) => { if (value) sp.set(key, value); else sp.delete(key) }), [write])
  const onSort = useCallback((key: string) => {
    const dir = sort?.key !== key ? 'asc' : sort.dir === 'asc' ? 'desc' : null
    write((sp) => { if (dir) sp.set('sort', `${key}:${dir}`); else sp.delete('sort') })
  }, [sort, write])
  const onSortPick = useCallback((next: SortState) => {
    write((sp) => { if (next) sp.set('sort', `${next.key}:${next.dir}`); else sp.delete('sort') })
  }, [write])
  const clearFilters = useCallback(() => { searchReset.current?.(); write((sp) => { for (const k of FILTER_KEYS) sp.delete(k) }) }, [write])
  const onPerPage = useCallback((n: number) => write((sp) => { sp.set('per_page', String(n)) }), [write])
  const hrefFor = (key: string, value: number) => hrefWith((sp) => { sp.set(key, String(value)) })
  const onToggle = useCallback((id: string) => setExpanded((prev) => { const next = new Set(prev); if (!next.delete(id)) next.add(id); return next }), [])

  // Approve sends the RAW dates / reason the admin saw (each row's approval_snapshot), so the server refuses an approval of values that changed
  // since. Looked up by id; held in a ref so the dispatch keeps its identity across the server refreshes that replace rows.
  const approvalSnapshots = useMemo(() => {
    const m = new Map<string, ApprovalSnapshot>()
    for (const s of sections) for (const r of s.rows) m.set(r.id, r.approval_snapshot)
    return m
  }, [sections])
  // Each row's status, to word a bulk cancel (an approved row carries the rollback warning).
  const statusById = useMemo(() => new Map(sections.flatMap((s) => s.rows.map((r) => [r.id, r.status] as const))), [sections])
  const approvalSnapshotsRef = useRef(approvalSnapshots)
  useEffect(() => { approvalSnapshotsRef.current = approvalSnapshots }, [approvalSnapshots])

  // Cancel / undo-approval of a started request can put the guard back on a store that has since closed: the server refuses first (nothing
  // changed). An admin gets the StoreClosedRevertDialog, anything else one long toast; the dispatch returns `quiet` so no second message shows.
  // Confirm re-runs the same call with `confirmClosedStore` and repaints.
  const storeClosed = useStoreClosedPrompt()
  const { intercept: interceptStoreClosed } = storeClosed

  /** The one dispatch of a transition: maps (row, to) to the real typed server actions. Never writes guard_requests itself (invariant #12). */
  const transition = useCallback(async (rowId: string, from: string, to: Target, reason?: string): Promise<RowActionResult> => {
    // One re-run for both prompts. The store-closed confirm sends the closed-store flag AND the licence reason this call carried; a LICENCE retry sends
    // the editor's reason AND the closed-store answer this call carried (the first call carried none: a store that closed meanwhile must ask again, not
    // be confirmed). A re-run that fails goes back through the prompt, so an answer the editor gave is kept and never asked twice.
    const reassignWith = (licenceReason?: string, movementId?: string, restoreDetId?: string) => (detachmentId: string) =>
      runRevertReassign(
        { request_id: rowId, kind: to === 'cancelled' ? 'cancel' : 'unapprove', reason: reason ?? null, detachmentId, ...(licenceReason ? { licenceOverrideReason: licenceReason } : {}), ...(movementId ? { expectedMovementId: movementId } : {}), ...(restoreDetId ? { expectedRestoreDetachmentId: restoreDetId } : {}) },
        storeClosed.refresh, interceptStoreClosed,
      )
    // `movementId` / `restoreDetId` are the movement and restore store the FIRST refusal named (the ones the dialog was built from), carried through every retry.
    const rerun = async (confirm: true | undefined, licenceReason?: string, movementId?: string, restoreDetId?: string) => {
      // A REJECTED re-run is caught by the prompt hook (fixed text, breadcrumb, one safe refresh), so only returned results are settled here:
      // the server answered, so an ok repaints and a returned error shows its text and runs any refresh an earlier rejection still owes.
      const again = to === 'cancelled'
        ? await cancelRequest({ request_id: rowId, reason: reason ?? null, confirmClosedStore: confirm, licenceOverrideReason: licenceReason, expectedMovementId: movementId, expectedRestoreDetachmentId: restoreDetId })
        : await unapproveRequest({ request_id: rowId, reason: reason ?? null, confirmClosedStore: confirm, licenceOverrideReason: licenceReason, expectedMovementId: movementId, expectedRestoreDetachmentId: restoreDetId })
      const owed = noteServerReached()
      if (again.ok) {
        announceConfirmedRestore(again, to === 'cancelled' ? 'Request cancelled.' : 'Request returned to Pending.')
        void safeRefresh()
      } else {
        if (interceptStoreClosed(again, () => rerun(true, licenceReason, movementId, restoreDetId), reassignWith(licenceReason, movementId, restoreDetId), (lr) => rerun(confirm, lr, movementId, restoreDetId))) {
          if (owed) void safeRefresh()
          return
        }
        if (again.error) toast.error(again.error, { duration: 5000 })
        if (owed) void safeRefresh()
      }
    }
    const confirmRestore = (movementId?: string, restoreDetId?: string) => () => rerun(true, undefined, movementId, restoreDetId)
    const licenceRetry = (movementId?: string, restoreDetId?: string) => (lr: string) => rerun(undefined, lr, movementId, restoreDetId)
    // Fail closed before any server round-trip. Every affordance that can reach here is already hidden when !canEdit; this is the backstop for any
    // path that isn't (and mirrors the server's own denial message).
    if (!canEdit) return { ok: false, error: 'Read-only access for your classification' }
    if (to === 'approved') {
      const expected = approvalSnapshotsRef.current.get(rowId)
      if (!expected) return { ok: false, error: SNAPSHOT_MISSING_MESSAGE }
      const r = await approveRequest({ request_id: rowId, expected })
      return r.ok ? { ok: true, message: 'Request approved.' } : { ok: false, error: r.error }
    }
    if (to === 'flagged') {
      const r = await flagRequest({ request_id: rowId, reason: reason ?? '' })
      return r.ok ? { ok: true, message: 'Request sent back for changes.' } : { ok: false, error: r.error }
    }
    if (to === 'cancelled') {
      const r = await cancelRequest({ request_id: rowId, reason: reason ?? null })
      if (r.ok) { announceFollowUp(r.followUp); return { ok: true, message: 'Request cancelled.' } }
      return interceptStoreClosed(r, confirmRestore(r.movementId, r.restoreDetachmentId), reassignWith(undefined, r.movementId, r.restoreDetachmentId), licenceRetry(r.movementId, r.restoreDetachmentId))
        ? { ok: false, quiet: true }
        : { ok: false, error: r.error }
    }
    // flagged → pending: the admin returns it without waiting for the filing supervisor to send it again.
    if (from === 'flagged' && to === 'pending') {
      const r = await unflagRequest({ request_id: rowId, reason: reason ?? null })
      return r.ok ? { ok: true, message: 'Request returned to Pending.' } : { ok: false, error: r.error }
    }
    // approved → pending: the admin undoes their approval. Reverts the started movement (if any) the same way cancel does.
    if (from === 'approved' && to === 'pending') {
      const r = await unapproveRequest({ request_id: rowId, reason: reason ?? null })
      if (!r.ok) {
        return interceptStoreClosed(r, confirmRestore(r.movementId, r.restoreDetachmentId), reassignWith(undefined, r.movementId, r.restoreDetachmentId), licenceRetry(r.movementId, r.restoreDetachmentId))
          ? { ok: false, quiet: true }
          : { ok: false, error: r.error }
      }
      announceFollowUp(r.followUp)
      // A soft note when the overnight job hadn't started the movement yet: no rollback was needed, but admins may wonder where it went.
      return { ok: true, message: r.data.rolledBack ? 'Request returned to Pending.' : "Approval undone. The overnight job hadn't started the movement yet, so nothing needed to be rolled back." }
    }
    return { ok: false, error: `Unsupported transition ${from} → ${to}` }
  }, [canEdit, interceptStoreClosed, safeRefresh, storeClosed.refresh])

  // ---- row actions: the row only asks. Sending back and cancelling (and undoing an approval) ask for a reason first; the rest run at once.
  const actions: RequestActionsApi = useMemo(() => ({
    busyAction: (row) => busy[row.id],
    locked: (row) => Boolean(busy[row.id]),
    onAct: (row, to) => {
      const from = row.status
      const go = (reason?: string) => { void run(row.id, to, () => transition(row.id, from, to, reason)) }
      if (to === 'flagged' || to === 'cancelled' || (to === 'pending' && from === 'approved')) {
        setReasonText('')
        setAsk({ to, from, count: 1, bulk: false, done: { v: false }, go, dismiss: () => {} })
        return
      }
      go()
    },
  }), [busy, run, transition])

  // ---- bulk actions. A call that REJECTS (network drop, a deploy invalidated the action id) may have landed in part: fixed sentence (never the
  // exception text), one breadcrumb and one safe refresh (h34), returned as a plain failure so the bar shows only this sentence. A NEXT_REDIRECT is
  // navigating away: quiet.
  const bulkRun = useCallback(async (name: string, verb: string, done: string, toStatus: Target, selection: BulkSelection, reason?: string): Promise<BulkResult> => {
    try {
      const ids = bulkSelectionIds(selection) ?? []
      // Each selected row's raw snapshot; an id with none (not on this page any more) fails its own row on the server.
      const expected: Record<string, ApprovalSnapshot> = {}
      if (toStatus === 'approved') for (const id of ids) { const snap = approvalSnapshotsRef.current.get(id); if (snap) expected[id] = snap }
      const r = await bulkTransitionRequests({ ids, toStatus, ...(toStatus === 'approved' ? { expected } : { reason }) })
      const owed = noteServerReached() // the action returned: the server answered
      if (!r.ok) {
        if (owed) void safeRefresh()
        return { ok: false, error: r.error }
      }
      const failed = r.results.filter((x) => !x.ok)
      if (failed.length > 0) {
        // A partly successful run still changed rows, so repaint those; all failed and nothing owed: no refresh.
        if (failed.length < ids.length || owed) void safeRefresh()
        return { ok: false, error: `${failed.length} of ${ids.length} failed: ${failed[0].error}` }
      }
      void safeRefresh()
      return { ok: true }
    } catch (e) {
      if (isNextRedirect(e)) return { ok: false, error: '' }
      addBreadcrumbLazy('action.rejected', `guard-request:bulk-${name}`)
      if (!isSignedOutRejection(e)) void safeRefresh()
      return { ok: false, error: actionFailureText(e, maybeDoneText(verb, done)) }
    }
  }, [safeRefresh])

  /** The bar waits here until the staff member answers the page's own reason dialog; dismissing it runs nothing and keeps the selection. */
  const askThenBulk = useCallback((name: string, verb: string, done: string, to: Target) => (selection: BulkSelection) =>
    new Promise<BulkResult>((resolve) => {
      const ids = bulkSelectionIds(selection) ?? []
      // A ticked id the page no longer holds (the selection survives paging) has an unknown status: word it as possibly approved, never as safe.
      const anyApproved = ids.some((id) => statusById.get(id) === 'approved')
      const anyUnknown = ids.some((id) => statusById.get(id) === undefined)
      setReasonText('')
      setAsk({
        to, from: to === 'pending' ? 'flagged' : anyApproved ? 'approved' : anyUnknown ? 'unknown' : 'pending', count: ids.length, bulk: true, done: { v: false },
        go: (reason) => { void bulkRun(name, verb, done, to, selection, reason).then(resolve) },
        dismiss: () => resolve({ ok: true, applied: 0, cancelled: true }),
      })
    }), [bulkRun, statusById])

  const bulkActions = canEdit ? [
    {
      label: 'Approve', tone: 'primary' as const, incompatibleKinds: ['transfer'],
      disabledReason: 'Transfer requests need an admin-assigned destination detachment. Deselect transfer rows to enable bulk approve.',
      onBulk: (sel: BulkSelection) => bulkRun('approve', 'Bulk approve', 'approved', 'approved', sel),
    },
    { label: requestTransitionLabel('flagged'), tone: 'neutral' as const, customConfirm: true, onBulk: askThenBulk('flag', 'Bulk send back', 'sent back', 'flagged') },
    { label: 'Cancel', tone: 'warning' as const, customConfirm: true, onBulk: askThenBulk('cancel', 'Bulk cancel', 'cancelled', 'cancelled') },
    { label: requestTransitionLabel('pending'), tone: 'neutral' as const, customConfirm: true, onBulk: askThenBulk('unflag', 'Bulk return to Pending', 'returned to Pending', 'pending') },
  ] : []

  const columns = guardRequestColumnsFor({ sort, onSort, canEdit, canViewEmployees: props.canViewEmployees ?? false, bulk: bulkMode && canEdit, expanded, onToggle, actions })
  const filtersActive = Boolean(props.initialQ || props.initialType || props.initialDetachment)
  const copy = ask ? askCopy(ask.to, ask.from, ask.count, ask.bulk) : null
  const closeAsk = () => { if (ask && !ask.done.v) ask.dismiss(); setAsk(null) }

  return (
    <BulkSelectionProvider bulkMode={bulkMode && canEdit}>
      <div className="space-y-4">
        <SLAMetricStrip metrics={props.metrics} />
        <div className="flex flex-wrap items-start justify-between gap-3">
          <FilterRow
            searchValue={props.initialQ}
            searchPlaceholder="Search guard name or code…"
            onSearchCommit={(v) => setParam('q', v.trim() || null)}
            searchResetRef={searchReset}
            detachmentId={props.initialDetachment}
            onDetachmentCommit={(id) => setParam('det', id)}
          >
            <label className="flex w-full min-w-0 items-center gap-1 text-sm text-muted-foreground sm:w-auto">
              Type
              <select value={props.initialType ?? ''} onChange={(e) => setParam('type', e.target.value || null)} className={cn(TAP_SELECT_MD, SELECT_CLASS, 'min-w-0 flex-1 sm:flex-none')}>
                <option value="">All types</option>
                {TYPE_OPTIONS.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
              </select>
            </label>
          </FilterRow>
          {canEdit && <BulkSelectToggle bulkMode={bulkMode} onBulkModeChange={setBulkMode} variant="outline" />}
        </div>
        <div className="[&_select]:min-h-[44px]"><MobileSort options={GUARD_REQUEST_SORT_OPTIONS} state={sort} setSort={onSortPick} /></div>
        {sections.map((s) => (
          <SectionPanel
            key={s.taxonomy.id}
            title={s.taxonomy.label}
            count={s.loadFailed ? undefined : s.totalRows}
            definition={s.taxonomy.definition}
            tickRows={canEdit && s.taxonomy.selectable !== false && !s.loadFailed ? s.rows.filter(requestTicks).map((r) => ({ id: r.id, kind: r.request_type })) : undefined}
          >
            {s.loadFailed ? (
              <p className="text-sm text-muted-foreground">This list could not be loaded. See the message above, then reload.</p>
            ) : (
              <>
                <ResponsiveTable
                  columns={columns}
                  rows={s.rows}
                  rowKey={(r) => r.id}
                  cardVariant="list"
                  cardDetails={{ open: (r) => expanded.has(r.id), onToggle: (r) => onToggle(r.id) }}
                  rowPadClass="py-3"
                  tableMinWidth="1500px"
                  // Details = Reason, Remarks, attachments and the links. canEdit stays false here: the status actions are the pinned cell's, so the panel
                  // does not repeat them (and its own "Change status" block is the supervisor portal's native-prompt path).
                  expandedRow={(r) => (expanded.has(r.id) ? <div id={detailsId(r.id)}><GuardRequestExpandedPanel row={r} canEdit={false} /></div> : null)}
                  emptyState={filtersActive
                    ? <EmptyState kind="no-match" message="No requests match these filters." onClearFilters={clearFilters} />
                    : <EmptyState kind="nothing-yet" message={s.taxonomy.emptyBody ?? 'No requests here.'} />}
                />
                {(s.totalRows > s.perPage || s.page > 1) && (
                  <div className="mt-3 overflow-hidden rounded-lg border">
                    <PaginationFooter
                      page={s.page} perPage={s.perPage} total={s.totalRows}
                      prevHref={s.page > 1 ? hrefFor(STATUS_PAGE_PARAM[s.taxonomy.id as GuardRequestQueueRow['status']], s.page - 1) : null}
                      nextHref={s.page * s.perPage < s.totalRows ? hrefFor(STATUS_PAGE_PARAM[s.taxonomy.id as GuardRequestQueueRow['status']], s.page + 1) : null}
                      perPageOptions={PER_PAGE_OPTIONS} onPerPageChange={onPerPage}
                    />
                  </div>
                )}
              </>
            )}
          </SectionPanel>
        ))}
      </div>
      <DropBusyFromSelection busy={busy} />
      <BulkBar actions={bulkActions} />
      <ConfirmActionDialog
        open={ask !== null}
        onOpenChange={(open) => { if (!open) closeAsk() }}
        title={copy?.title ?? ''}
        description={copy?.description ?? ''}
        confirmLabel={copy?.confirm ?? 'Confirm'}
        confirmVariant={copy?.destructive ? 'destructive' : 'default'}
        confirmDisabled={Boolean(copy?.required) && !reasonText.trim()}
        cancelLabel={copy?.destructive ? 'Keep request' : 'Cancel'}
        onConfirm={() => {
          const a = ask
          if (!a) return
          a.done.v = true // the dialog closing after a confirm is not a dismissal
          setAsk(null)
          a.go(reasonText.trim() || undefined)
        }}
      >
        <label className="mt-3 block text-sm font-medium">
          {copy?.noun}
          <Textarea value={reasonText} onChange={(e) => setReasonText(e.currentTarget.value)} rows={3} className="mt-1" />
        </label>
      </ConfirmActionDialog>
      {storeClosed.dialog}
      <BackToTop />
    </BulkSelectionProvider>
  )
}
