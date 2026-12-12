'use client'

// components/admin/movements/BorrowedView.tsx
//
// Spec B (B2) — polished client view for the Borrowed guards tab. Receives plain-data rows from the RSC boundary.
//   • Filter chips Overdue · Active · Returned · All with per-bucket counts (search-aware). With no ?filter= in the URL the
//     view opens on Overdue when it has rows, else Active; an explicit ?filter= (Out Guards' "borrowed guards overdue" link) wins
//   • Cards / Table toggle on desktop (useListView); phones always get cards and no toggle
//   • Urgency-colored countdown Badge (overdue red / soon amber / normal sky)
//   • One row layout (design §10.8, as on Out Guards / New Guards / Records): ONE main button ("Return now"), "Action ···"
//     (Extend return date… / Edit record / Copy details / Cancel / Delete) and a Details ▾ toggle
//   • Return now → ConfirmActionDialog confirm (h34); a guard with two or more open loans gets an amber notice and a disabled button (D2);
//     a return that closed the loan WITHOUT moving the guard ("stamped") says so on the row (O24)
//   • Return now on a guard known to be off the loan (row.guardStatus not 'borrowed', e.g. on leave) says the return only closes the loan
//   • "Cancel this loan" under that notice, on the ONE loan of a two-loan chain whose cancel is provably safe (row.safeCancel; ConfirmActionDialog)
//   • Per-filter empty states with icon + subtext
//   • Client-side pagination at PAGE_SIZE=25
//   • canEdit (#1916): a view-only deployment admin sees no write control; isSuperAdmin gates Delete (in the menu)
//   • The phone card is the PR 1 face (name, <= 2 chips, one fact line, buttons); everything else is in its Details region
//   • The desktop table fits 1,366 px with the sidebar open (fixed column budget, no sticky column); Details opens one full-width row

import { Fragment, useEffect, useRef, useState, useTransition } from 'react'
import { useUrlParams } from '@/lib/use-url-params'
import { cn } from '@/lib/utils'
import { TAP_ALWAYS, TAP_MD, TAP_ROW_MD } from '@/lib/ui/tap-target'
import { Clock, AlertTriangle, CheckCircle2, ArrowRight, Users } from 'lucide-react'
import {
  deriveBorrowedState,
  returnCountdownLabel,
  borrowedUrgency,
} from '@/lib/movements/borrowed'
import {
  returnBorrowedMovement,
  extendBorrowedReturn,
  cancelLoanSafely,
} from '@/app/dashboard/admin/deployment/guard-movement/actions'
import StatusPill from '@/components/admin/queue-page/StatusPill'
import {
  announceFollowUp,
  announceConfirmedRestore,
  useStoreClosedPrompt,
} from '@/components/movements/StoreClosedRevertDialog'
import ViewToggle from '@/components/ui/ViewToggle'
import { useListView } from '@/lib/use-table-view'
import { useCardColumns, CARD_GRID_CLASS, type CardCols } from '@/lib/use-card-columns'
import CardColumnsControl from '@/components/admin/CardColumnsControl'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { runMovementRevertReassign } from '@/lib/movements/revert-reassign-announce'
import { announceRevertReassignRejected } from '@/lib/guard-requests/revert-reassign-announce'
import { returnManyLoansMessage, returnNotMovedCopy, RETURN_OUTCOME_UNKNOWN_MESSAGE } from '@/lib/movements/return-borrowed'
import { SAFE_CANCEL_TITLE, SAFE_CANCEL_UNKNOWN_MESSAGE, safeCancelConfirmCopy } from '@/lib/movements/safe-cancel-messages'
import type { SafeCancel } from '@/lib/movements/open-loans'
import CoverageCell from '@/app/dashboard/admin/deployment/guard-movement/CoverageCell'
import MovementRowActions, { type MovementRowActionsProps } from '@/components/movements/MovementRowActions'
import MovementChip from '@/components/movements/MovementChip'
import GroupFilterChips from '@/components/movements/GroupFilterChips'
import { PlainTh } from '@/components/movements/TableControls'
import { ReasonCell } from '@/components/movements/ReasonCell'
import { RemarksCell } from '@/components/movements/RemarksCell'
import type { PoolFigures } from '@/lib/demand/relievers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import Link from 'next/link'
import { PhtDate } from '@/components/datetime/PhtDate'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import ClosedStoreChip from '@/components/movements/ClosedStoreChip'
import { fmtLongDate } from '@/app/dashboard/admin/deployment/guard-movement/tracker/row-display'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

const GUARD_PROFILE_BASE = '/dashboard/admin/human-resources/employees'
const DETACHMENT_BASE = '/dashboard/admin/clients/detachments'
const REPORT_BASE = '/dashboard/admin/deployment/guard-movement'

// ── Types ─────────────────────────────────────────────────────────────────────

export type BorrowedRow = {
  id: string
  /** The guard (employees.id) of the loan. */
  guardId: string
  /** The guard's CURRENT employees.status as the page read it (null/absent: unknown). Only sets what the Return confirm promises: when it
   *  is known and not 'borrowed', gm_return_borrowed would stamp the loan without moving the guard. The database stays the authority. */
  guardStatus?: string | null
  /** Returned loans only: the Assignment Order form for the guard in review-placement mode, set when the loan was closed without the guard
   *  being moved back (derived on the server by needsPlacementReview). Null/absent = no shortcut. */
  placementReviewHref?: string | null
  /** How many OPEN loans the guard has, any detachment (1 when the page could not count: the server stays the authority). */
  openLoanCount: number
  /** Set on the ONE row of a two-loan chain whose cancel is provably safe (lib/movements/safe-cancel-loan.ts): the "Cancel this loan"
   *  button shows beside the two-loans notice. Null/absent everywhere else; the database re-checks the rule at click time. */
  safeCancel?: SafeCancel | null
  guardName: string
  guardCode: string
  homeName: string
  /** The loan's home detachment (prior_detachment_id): the Details route links to it. Null/absent: plain text. */
  homeDetId?: string | null
  /** Set when the loan is OPEN and its home store (prior_detachment_id) is terminated: the closing day (null = a legacy undated closure).
   *  Read-time only, no column. Shows the "Home store closed" chip so the admin knows before "Return now" that the return will offer
   *  "Return without a store". Null/absent: the home store is open, unknown, or the loan is returned. */
  homeClosed?: { endDate: string | null } | null
  borrowingName: string
  borrowingDetId: string | null
  outDate: string | null
  expectedReturn: string | null
  returnedAt: string | null
  /** Who returned the loan (returned_by resolved to a name). Null when returned_by is NULL (the nightly job, or a press before 4b) or unresolved. */
  returnedByName: string | null
  notes: string | null
  reviewerNotes: string | null
  createdAt: string | null
  submittedByName: string | null
  /** Relievers + MDDBDO for the BORROWING detachment. Null when the borrowing
   *  detachment has no IDOF demand or no reliever_ratio configured. */
  relievers: PoolFigures | null
  /** Today coverage (IDOF authorized vs on-duty) for the borrowing detachment. */
  coverage: { authorized: number; onDuty: number } | null
  /** Main-detachment name when the borrowing detachment is a sub: coverage + relievers are then the POOL's (admin-only). */
  pooledWith: string | null
}

type FilterType = 'active' | 'overdue' | 'returned' | 'all'

const FILTER_LABELS: Record<FilterType, string> = {
  active:   'Active',
  overdue:  'Overdue',
  returned: 'Returned',
  all:      'All',
}

/** Chip order: the loans that need action first. */
const FILTERS: FilterType[] = ['overdue', 'active', 'returned', 'all']

const PAGE_SIZE = 25

// ── Date helpers ──────────────────────────────────────────────────────────────

/** "Returned by {name} on {date}" / "Returned on {date}" under the Returned pill. returned_at is an instant: PhtDate, never fmtDate.
 *  `hidePlacement`: the row already carries "Review placement" as its main button (the table), so the link is not repeated. */
function ReturnedLine({ row, hidePlacement = false }: { row: BorrowedRow; hidePlacement?: boolean }) {
  if (!row.returnedAt) return null
  return (
    <p data-testid="returned-line" className="mt-1 text-xs text-gray-500">
      {row.returnedByName ? `Returned by ${row.returnedByName} on ` : 'Returned on '}
      <PhtDate instant={row.returnedAt} />
      {row.placementReviewHref && !hidePlacement && (
        <>
          {' · '}
          {/* tap-ok: an inline link mid-sentence in the Returned line; its row must not grow */}
          <Link href={row.placementReviewHref} className="font-medium text-sky-700 underline underline-offset-2 hover:text-sky-900">
            Review placement
          </Link>
        </>
      )}
    </p>
  )
}

function fmtDate(d: string | null): string {
  if (!d) return '—'
  // Pin to noon UTC so the calendar day is stable across timezones (CLAUDE.md #5)
  return new Date(d + 'T12:00:00Z').toLocaleDateString('en-PH', {
    year: 'numeric', month: 'short', day: 'numeric',
  })
}

// ── Urgency Badge ─────────────────────────────────────────────────────────────

type UrgencyLevel = 'returned' | 'overdue' | 'soon' | 'normal'

const URGENCY_CLASSES: Record<UrgencyLevel, string> = {
  returned: 'bg-gray-100 text-gray-500 border-gray-200',
  overdue:  'bg-red-100 text-red-700 border-red-200',
  soon:     'bg-amber-100 text-amber-700 border-amber-200',
  normal:   'bg-sky-100 text-sky-700 border-sky-200',
}

function UrgencyIcon({ urgency }: { urgency: UrgencyLevel }) {
  const cls = 'shrink-0'
  if (urgency === 'returned') return <CheckCircle2 className={cls} size={12} />
  if (urgency === 'overdue')  return <AlertTriangle className={cls} size={12} />
  return <Clock className={cls} size={12} />
}

function CountdownBadge({ row, today }: { row: BorrowedRow; today: string }) {
  const urgency = borrowedUrgency(
    { returned_at: row.returnedAt, expected_return: row.expectedReturn },
    today,
  )
  const label = returnCountdownLabel(
    { returned_at: row.returnedAt, expected_return: row.expectedReturn },
    today,
  )
  return (
    <Badge
      className={`tabular-nums gap-1 ${URGENCY_CLASSES[urgency]}`}
      variant="outline"
    >
      <UrgencyIcon urgency={urgency} />
      {label}
    </Badge>
  )
}

/** The view's `useSafeRefresh()` (h34): the one probe-then-refresh the row dialogs run after an action. */
type SafeRefresh = ReturnType<typeof useSafeRefresh>

// ── Extend dialog (opened from the Action menu's "Extend return date…") ────────

function ExtendDialog({
  open,
  onOpenChange,
  movementId,
  currentExpected,
  today,
  safeRefresh,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  movementId: string
  currentExpected: string | null
  today: string
  safeRefresh: SafeRefresh
}) {
  const [isPending, startTransition] = useTransition()
  const [newDate, setNewDate] = useState(currentExpected ?? today)
  const [error, setError] = useState<string | null>(null)

  function handleSave() {
    if (!newDate) { setError('Pick a date.'); return }
    if (newDate <= (currentExpected ?? today)) {
      setError('New date must be after the current expected return.')
      return
    }
    setError(null)
    startTransition(async () => {
      const fd = new FormData()
      fd.append('movementId', movementId)
      fd.append('expectedReturn', newDate)
      try {
        const res = await extendBorrowedReturn(fd)
        // The action returned (ok or a returned error): the server answered, so a connection-lost toast / armed retry from an earlier rejected
        // attempt is stale. `owed`: that attempt may have committed and nothing has repainted since.
        const owed = noteServerReached()
        if ('error' in res && res.error) {
          setError(res.error)
          if (owed) void safeRefresh() // a returned error revalidated nothing: run the owed recovery refresh
        } else {
          onOpenChange(false)
          setNewDate(currentExpected ?? today)
          await safeRefresh({ startTransition })
        }
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'borrowed:extend-return')
        // Rejected (network drop / deploy / crash) — the new date may have landed and
        // extendBorrowedReturn no longer revalidates: one safe refresh (h34). The dialog stays open
        // with the fixed message so the admin can retry.
        setError(actionFailureText(e, 'Extend failed — check your connection and try again.'))
        if (!isSignedOutRejection(e)) void safeRefresh()
      }
    })
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { onOpenChange(o); if (!o) setError(null) }}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>Extend return date</DialogTitle>
          <DialogDescription>
            Must be after {currentExpected ? fmtDate(currentExpected) : 'today'}.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <Input
            type="date"
            value={newDate}
            min={today}
            onChange={(e) => { setNewDate(e.target.value); setError(null) }}
            disabled={isPending}
            className={cn('h-8 text-sm', TAP_MD)}
          />
          {error && (
            <p className="text-xs text-red-600">{error}</p>
          )}
          <div className="flex gap-2">
            <Button
              size="sm"
              onClick={handleSave}
              disabled={isPending}
              className={cn('flex-1', TAP_MD)}
            >
              {isPending ? 'Saving…' : 'Save'}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => { onOpenChange(false); setError(null) }}
              disabled={isPending}
              className={TAP_MD}
            >
              Cancel
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

// ── Return confirm (opened by the row's main "Return now" button) ───────────────

function ReturnDialog({
  open,
  onOpenChange,
  onPendingChange,
  movementId,
  guardName,
  homeName,
  guardStatus,
  onError,
  onNotice,
  safeRefresh,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Reports the in-flight return up, so the row's main button is disabled while it runs. */
  onPendingChange: (pending: boolean) => void
  movementId: string
  guardName: string
  homeName: string
  guardStatus?: string | null
  onError: (msg: string) => void
  /** A return that succeeded but needs the admin's attention (the guard was not moved). */
  onNotice: (msg: string) => void
  /** The view's useSafeRefresh: this dialog unmounts with its row (filter / page / view change), which would drop a pending probe. */
  safeRefresh: SafeRefresh
}) {
  const [isPending, startTransition] = useTransition()
  useEffect(() => { onPendingChange(isPending) }, [isPending, onPendingChange])
  // Two clicks can land before the first re-render disables the button: only the first reaches the action.
  const inFlight = useRef(false)
  // The home store has since closed (nothing written): an admin may restore the guard without a store.
  const storeClosed = useStoreClosedPrompt()
  // The guard is known to be off this loan (e.g. on leave): the return only closes the loan, so the confirm must not promise a restore.
  const notMovedCopy = returnNotMovedCopy(guardName, guardStatus)

  // `confirmClosedStore` is sent ONLY on the retry the admin confirmed in StoreClosedRevertDialog.
  async function runReturn(confirmClosedStore?: true, licenceOverrideReason?: string): Promise<void> {
    const fd = new FormData()
    fd.append('movementId', movementId)
    if (confirmClosedStore) fd.append('confirmClosedStore', 'true')
    // A Deployment editor's licence reason, sent ONLY on the retry they typed it in (the database decides whether it counts).
    if (licenceOverrideReason) fd.append('licenceOverrideReason', licenceOverrideReason)
    const res = await returnBorrowedMovement(fd)
    // Returned (ok or a returned error): the server answered; `owed` = an earlier rejected attempt may have committed and nothing has repainted.
    const owed = noteServerReached()
    if ('error' in res && res.error) {
      // A lost reply (outcomeUnknown): the return may have landed, so repaint once, as the Cancel button next to it does (#2017). Any other
      // returned error wrote nothing, unless an earlier rejected attempt is owed a refresh. ONE refresh either way, and one breadcrumb (h34).
      const outcomeUnknown = 'outcomeUnknown' in res && res.outcomeUnknown === true
      if (outcomeUnknown) addBreadcrumbLazy('action.rejected', 'borrowed:return')
      if (outcomeUnknown || owed) void safeRefresh() // a returned error revalidated nothing: run the recovery refresh
      // The licence retry keeps the closed-store answer THIS call carried (never confirms a store the editor was not asked about).
      if (storeClosed.intercept(res, () => confirmedRetry(licenceOverrideReason), (id) => confirmedReassign(id, licenceOverrideReason), (lr) => licenceRetry(confirmClosedStore, lr))) { onOpenChange(false); return }
      onError(res.error as string)
      return
    }
    const restored = { followUp: 'followUp' in res ? res.followUp : undefined, restoredWithoutStore: 'restoredWithoutStore' in res ? res.restoredWithoutStore : undefined }
    if (confirmClosedStore) announceConfirmedRestore(restored)
    else announceFollowUp(restored.followUp, restored.restoredWithoutStore)
    // The loan was closed but the guard was NOT moved: not a normal return, so say so (a toast, and on the row).
    const notice = 'notice' in res ? res.notice : undefined
    if (notice) {
      announceFollowUp(notice)
      onNotice(notice)
    }
    await safeRefresh({ startTransition })
  }

  // A rejected call (network drop / deploy / crash): the return may have landed and returnBorrowedMovement no longer revalidates, so say so
  // (pressing Return again is safe) and repaint once. Fixed text, never the exception text (h34).
  function onRejected(e: unknown) {
    addBreadcrumbLazy('action.rejected', 'borrowed:return')
    onError(actionFailureText(e, RETURN_OUTCOME_UNKNOWN_MESSAGE))
    if (!isSignedOutRejection(e)) void safeRefresh()
  }

  // The retry the admin confirmed in the prompt runs inside the prompt hook, whose own catch only toasts (no repaint): catch the rejection
  // HERE so it gets the same fixed text, breadcrumb and one safe refresh as the first call, and the hook's catch never also toasts. A redirect
  // is rethrown (the hook ignores it).
  async function licenceRetry(confirmClosedStore: true | undefined, licenceReason: string): Promise<void> {
    try {
      await runReturn(confirmClosedStore, licenceReason)
    } catch (e) {
      if (isNextRedirect(e)) throw e
      onRejected(e)
    }
  }

  async function confirmedRetry(licenceOverrideReason?: string): Promise<void> {
    try {
      await runReturn(true, licenceOverrideReason)
    } catch (e) {
      if (isNextRedirect(e)) throw e
      onRejected(e)
    }
  }

  // X2: the prompt's third choice, return AND move the guard to an open store (the loan's own return step, then an assignment order).
  // Like confirmedRetry it runs inside the prompt hook, so a rejection is caught HERE (one breadcrumb, one safe refresh: the return step
  // may have committed) and never reaches the hook's toast-only catch. It says so in a TOAST with the reassign wording (the return-only row
  // text would vanish with the row the repaint removes, and never says the reassignment may not have been made). A redirect is rethrown.
  async function confirmedReassign(detachmentId: string, licenceOverrideReason?: string): Promise<void> {
    try {
      await runMovementRevertReassign(
        { movementId, kind: 'return', detachmentId, ...(licenceOverrideReason ? { licenceOverrideReason } : {}) },
        () => { void safeRefresh() }, storeClosed.intercept,
      )
    } catch (e) {
      if (isNextRedirect(e)) throw e
      addBreadcrumbLazy('action.rejected', 'borrowed:return')
      announceRevertReassignRejected(e)
      if (!isSignedOutRejection(e)) void safeRefresh()
    }
  }

  function handleConfirm() {
    if (inFlight.current) return
    inFlight.current = true
    startTransition(async () => {
      try {
        await runReturn()
      } catch (e) {
        if (isNextRedirect(e)) return // the action succeeded and redirected
        onRejected(e)
      } finally {
        inFlight.current = false
        onOpenChange(false)
      }
    })
  }

  return (
    <>
      <ConfirmActionDialog
        open={open}
        onOpenChange={onOpenChange}
        title={`Return ${guardName}?`}
        description={
          notMovedCopy ?? (
            <>
              This will mark the loan returned and restore <strong>{guardName}</strong> to their home detachment{' '}
              <strong>{homeName}</strong>. The action cannot be undone.
            </>
          )
        }
        confirmLabel="Return now"
        pendingLabel="Returning…"
        pending={isPending}
        onConfirm={handleConfirm}
      />
      {storeClosed.dialog}
    </>
  )
}

// ── Safe cancel (the two-loans notice) ───────────────────────────────────────────

function SafeCancelDialog({
  movementId,
  guardName,
  atName,
  homeName,
  onError,
  safeRefresh,
}: {
  movementId: string
  guardName: string
  atName: string | null
  homeName: string | null
  onError: (msg: string) => void
  safeRefresh: SafeRefresh
}) {
  const [isPending, startTransition] = useTransition()
  const [open, setOpen] = useState(false)
  // Two clicks can land before the first re-render disables the button: only the first reaches the action.
  const inFlight = useRef(false)
  // The expired-licence duty block can refuse the cancel (the older loan's return cannot be proven): a Deployment editor is asked for a reason.
  const storeClosed = useStoreClosedPrompt()

  function handleConfirm(licenceReason?: string) {
    if (inFlight.current) return
    inFlight.current = true
    startTransition(async () => {
      try {
        const res = await cancelLoanSafely({ movementId, ...(licenceReason ? { licenceOverrideReason: licenceReason } : {}) })
        const owed = noteServerReached() // returned (ok or a refusal): the server answered; see ExtendDialog
        if (res.ok) {
          await safeRefresh({ startTransition })
        } else {
          // Includes the closed-store refusal (the older loan's store has since closed): app-built text, no confirm is offered on this flow.
          // A licence refusal is the one exception: an editor gets the reason prompt, anyone else the fixed sentence as a toast.
          if (!storeClosed.intercept(res, () => undefined, undefined, (lr) => handleConfirm(lr))) onError(res.error)
          // A lost reply: the cancel may have landed, so repaint once. Any other refusal wrote nothing, unless an earlier rejected attempt is owed a refresh.
          if (res.outcomeUnknown || owed) await safeRefresh({ startTransition })
        }
      } catch (e) {
        if (isNextRedirect(e)) return // the action succeeded and redirected
        addBreadcrumbLazy('action.rejected', 'borrowed:cancel-loan')
        // Rejected (network drop / deploy / crash): the cancel may have landed. Fixed text, never the exception text; repaint once.
        onError(actionFailureText(e, SAFE_CANCEL_UNKNOWN_MESSAGE))
        if (!isSignedOutRejection(e)) void safeRefresh()
      } finally {
        inFlight.current = false
        setOpen(false)
      }
    })
  }

  return (
    <>
      <Button variant="outline" size="xs" disabled={isPending} onClick={() => setOpen(true)} className={TAP_MD}>
        Cancel this loan
      </Button>
      <ConfirmActionDialog
        open={open}
        onOpenChange={setOpen}
        title={SAFE_CANCEL_TITLE}
        description={safeCancelConfirmCopy({ guardName, atName, homeName })}
        confirmLabel="Cancel loan"
        pendingLabel="Cancelling…"
        pending={isPending}
        onConfirm={() => handleConfirm()}
      />
      {storeClosed.dialog}
    </>
  )
}

// ── Empty state ───────────────────────────────────────────────────────────────

const EMPTY_META: Record<FilterType, { title: string; sub: string }> = {
  active:   { title: 'No active loans',   sub: 'Guards on loan will appear here while they are still within their return window.' },
  overdue:  { title: 'No overdue loans',  sub: 'Loans that have passed their expected return date will appear here.' },
  returned: { title: 'No returned loans', sub: 'Completed loans will appear here once a guard has been returned.' },
  all:      { title: 'No loans',          sub: 'Every loan, open and returned, will appear here.' },
}

function EmptyState({ filter, search }: { filter: FilterType; search?: string }) {
  const hasSearch = !!search?.trim()
  const { title, sub } = hasSearch
    ? {
        title: `No ${FILTER_LABELS[filter].toLowerCase()} loans match “${search!.trim()}”`,
        sub: 'No guard name or code in this bucket matches your search. Try a different term or clear the search.',
      }
    : EMPTY_META[filter]
  return (
    <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed border-gray-300 bg-gray-50 px-6 py-12 text-center">
      <Users className="text-gray-300" size={32} />
      <div>
        <p className="text-sm font-medium text-gray-700">{title}</p>
        <p className="mt-1 text-xs text-gray-500 max-w-xs">{sub}</p>
      </div>
    </div>
  )
}

// ── Pagination ────────────────────────────────────────────────────────────────

function Pagination({
  page,
  totalPages,
  total,
  onPage,
}: {
  page: number
  totalPages: number
  total: number
  onPage: (n: number) => void
}) {
  if (totalPages <= 1) return null
  const start = (page - 1) * PAGE_SIZE + 1
  const end = Math.min(page * PAGE_SIZE, total)

  // Build a compact page number list: always show first/last + window around current
  const pages: (number | '…')[] = []
  for (let n = 1; n <= totalPages; n++) {
    if (n === 1 || n === totalPages || (n >= page - 1 && n <= page + 1)) {
      pages.push(n)
    } else if (pages[pages.length - 1] !== '…') {
      pages.push('…')
    }
  }

  return (
    <div className="flex items-center justify-between gap-4 text-xs text-gray-500 pt-1">
      <span>{start}–{end} of {total}</span>
      <div className="flex items-center gap-1">
        <button
          onClick={() => onPage(page - 1)}
          disabled={page === 1}
          className={cn('rounded border border-gray-300 px-2 py-1 hover:bg-gray-50 disabled:opacity-40 disabled:pointer-events-none', TAP_MD)}
        >
          ← Prev
        </button>
        {pages.map((n, i) =>
          n === '…' ? (
            <span key={`ellipsis-${i}`} className="px-1 text-gray-400">…</span>
          ) : (
            <button
              key={n}
              onClick={() => onPage(n as number)}
              className={`rounded border px-2 py-1 ${
                n === page
                  ? 'border-sky-500 bg-sky-50 text-sky-700 font-medium'
                  : 'border-gray-300 hover:bg-gray-50'
              } ${TAP_MD}`}
            >
              {n}
            </button>
          )
        )}
        <button
          onClick={() => onPage(page + 1)}
          disabled={page === totalPages}
          className={cn('rounded border border-gray-300 px-2 py-1 hover:bg-gray-50 disabled:opacity-40 disabled:pointer-events-none', TAP_MD)}
        >
          Next →
        </button>
      </div>
    </div>
  )
}

/** B3: the "Home store closed" chip on an OPEN loan whose home store has closed (never on a returned loan). */
function HomeClosedChip({ row }: { row: BorrowedRow }) {
  if (row.returnedAt || !row.homeClosed) return null
  return (
    <div className="mt-1">
      <ClosedStoreChip
        label="Home store closed"
        endDate={row.homeClosed.endDate}
        definition={`${row.homeName} has closed. Return now will offer to return the guard without a store.`}
      />
    </div>
  )
}

// ── Row actions (shared between table + cards) ────────────────────────────────

function RowActions({
  row,
  today,
  variant,
  details,
  actionError,
  notice,
  onError,
  onNotice,
  canEdit,
  isSuperAdmin,
  safeRefresh,
}: {
  row: BorrowedRow
  today: string
  variant: 'table' | 'card'
  details: NonNullable<MovementRowActionsProps['details']>
  actionError: string | undefined
  /** A returned-but-not-moved notice for this row (O24), or undefined. */
  notice: string | undefined
  onError: (id: string, msg: string) => void
  onNotice: (id: string, msg: string) => void
  canEdit: boolean
  isSuperAdmin: boolean
  safeRefresh: SafeRefresh
}) {
  const [returnOpen, setReturnOpen] = useState(false)
  const [returnPending, setReturnPending] = useState(false)
  const [extendOpen, setExtendOpen] = useState(false)
  // Return/Extend/Cancel all require an active loan. Copy and Delete remain
  // available on returned loans so historical rows can be copied or removed.
  // isReturned=true suppresses Cancel inside MovementRowActions; Copy + Delete
  // are always emitted regardless of returned state.
  // D2: two or more open loans cannot be returned with "Return now"; say so before the click (the server refuses it too).
  const twoLoans = !row.returnedAt && row.openLoanCount >= 2
  const twoLoansMessage = twoLoans ? returnManyLoansMessage(row.openLoanCount) : undefined
  const editsOpenLoan = !row.returnedAt && canEdit
  // The row's ONE main button. canEdit (#1916): a view-only deployment admin sees no write control here; the server actions refuse them too.
  const primary: MovementRowActionsProps['primary'] = editsOpenLoan
    ? { label: 'Return now', onClick: () => setReturnOpen(true), disabled: returnPending || !!twoLoansMessage, title: twoLoansMessage }
    : row.returnedAt && canEdit && row.placementReviewHref
      ? { label: 'Review placement', href: row.placementReviewHref }
      : undefined
  return (
    // A click inside the row's dialogs (they portal out but bubble through this tree) must not reach the row / card and toggle Details.
    <div className="flex flex-col items-stretch gap-1.5" onClick={(e) => e.stopPropagation()}>
      <MovementRowActions
        variant={variant}
        movementId={row.id}
        movementType="on_duty_borrowed"
        reviewStatus="borrowed"
        tab="borrowed"
        isReturned={!!row.returnedAt}
        canEdit={canEdit}
        isSuperAdmin={isSuperAdmin}
        guardId={row.guardId}
        guardName={row.guardName}
        guardCode={row.guardCode}
        detachmentName={row.borrowingName}
        expectedReturn={row.expectedReturn}
        startDate={row.outDate}
        reason={row.notes}
        submittedByName={row.submittedByName}
        submittedAt={row.createdAt}
        primary={primary}
        onExtend={editsOpenLoan ? () => setExtendOpen(true) : undefined}
        details={details}
      />
      {editsOpenLoan && (
        <>
          <ReturnDialog
            open={returnOpen}
            onOpenChange={setReturnOpen}
            onPendingChange={setReturnPending}
            movementId={row.id}
            guardName={row.guardName}
            homeName={row.homeName}
            guardStatus={row.guardStatus}
            onError={(msg) => onError(row.id, msg)}
            onNotice={(msg) => onNotice(row.id, msg)}
            safeRefresh={safeRefresh}
          />
          <ExtendDialog
            open={extendOpen}
            onOpenChange={setExtendOpen}
            movementId={row.id}
            currentExpected={row.expectedReturn}
            today={today}
            safeRefresh={safeRefresh}
          />
        </>
      )}
      {/* A column, not a row: the sentence wraps (width-capped, so a long one cannot stretch the Action column) and the button sits
          on its own line below it. whitespace-normal: the table's cells are whitespace-nowrap, which would keep it on one line. */}
      {twoLoansMessage && (
        <div className="flex w-full max-w-xs flex-col items-start gap-1.5 mt-0.5 text-left whitespace-normal">
          <p className="flex items-start gap-1 text-xs text-amber-700">
            <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden />
            <span>{twoLoansMessage}</span>
          </p>
          {row.safeCancel && canEdit && (
            <SafeCancelDialog
              movementId={row.safeCancel.movementId}
              guardName={row.guardName}
              atName={row.safeCancel.atName}
              homeName={row.safeCancel.homeName}
              onError={(msg) => onError(row.id, msg)}
              safeRefresh={safeRefresh}
            />
          )}
        </div>
      )}
      {notice && (
        <p role="status" className="flex w-full max-w-xs items-start gap-1 text-left text-xs text-amber-700 mt-0.5 whitespace-normal">
          <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden />
          <span>{notice}</span>
        </p>
      )}
      {actionError && (
        <p className="w-full max-w-xs text-xs text-red-600 mt-0.5 whitespace-normal">{actionError}</p>
      )}
    </div>
  )
}

// ── Table view ────────────────────────────────────────────────────────────────

// Column width ratios (px values only set proportions; rendered as a percentage of the total so the table fills its box). They sum
// to the table's minimum width, so it fits the content box (1,038 px) at 1,366 px with the sidebar open and only scrolls sideways below
// that. Order: Status, Guard, Route, Dates, Reason, Remarks, Coverage, Actions.
// Guard has the same room as Records' Guard column (156 - 12 px padding) for a long unbreakable surname; Route wraps between words.
// Measured at 1,366 px under DejaVu Sans (CI's font): Status 114 holds the widest pill "Borrowed", Dates 146 holds "Overdue 123d" /
// "123 days left", each with >= 10 px spare. Coverage gives up the width: Out Guards' same CoverageCell keeps ~24 px spare at 96 px.
const COL_WIDTHS = [114, 156, 150, 146, 100, 110, 102, 150]
const COL_WIDTHS_TOTAL = COL_WIDTHS.reduce((a, b) => a + b, 0)
const TABLE_MIN_WIDTH = COL_WIDTHS_TOTAL

/** The loan's lifecycle pill (Borrowed / Overdue / Returned). */
function StateCell({ row, state, hidePlacement }: { row: BorrowedRow; state: ReturnType<typeof deriveBorrowedState>; hidePlacement: boolean }) {
  return state === 'returned' ? (
    <>
      <StatusPill tone="acknowledged" label="Returned" />
      <ReturnedLine row={row} hidePlacement={hidePlacement} />
    </>
  ) : state === 'overdue' ? (
    <StatusPill tone="flagged" label="Overdue" />
  ) : (
    <StatusPill tone="borrowed" />
  )
}

function TableView({
  rows,
  today,
  actionError,
  notices,
  onError,
  onNotice,
  canEdit,
  isSuperAdmin,
  safeRefresh,
}: {
  rows: BorrowedRow[]
  today: string
  actionError: Record<string, string>
  notices: Record<string, string>
  onError: (id: string, msg: string) => void
  onNotice: (id: string, msg: string) => void
  canEdit: boolean
  isSuperAdmin: boolean
  safeRefresh: SafeRefresh
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null)
  return (
    <div className="rounded-lg border border-gray-200 bg-white overflow-auto max-h-[70dvh]">
      <table className="text-sm w-full table-fixed" style={{ minWidth: `${TABLE_MIN_WIDTH}px` }}>
        <colgroup>
          {COL_WIDTHS.map((w, i) => <col key={i} style={{ width: `${(w / COL_WIDTHS_TOTAL) * 100}%` }} />)}
        </colgroup>
        <thead className="sticky top-0 z-20 bg-gray-50 border-b border-gray-200">
          <tr>
            <PlainTh normalCase label="Status" />
            <PlainTh normalCase label="Guard" />
            <PlainTh normalCase label="Route" />
            <PlainTh normalCase label="Dates" />
            <PlainTh normalCase label="Reason" />
            <PlainTh normalCase label="Remarks" />
            <PlainTh normalCase label="Coverage" />
            <PlainTh normalCase label="Actions" />
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100">
          {rows.map((row) => {
            const state = deriveBorrowedState(
              { returned_at: row.returnedAt, expected_return: row.expectedReturn },
              today,
            )
            const isExpanded = expandedId === row.id
            const detailsId = `gm-row-details-${row.id}`
            const toggle = () => setExpandedId(isExpanded ? null : row.id)
            return (
              <Fragment key={row.id}>
                <tr
                  className={cn('group hover:bg-gray-50 align-top cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500', TAP_ROW_MD, isExpanded && 'bg-blue-50/30')}
                  tabIndex={0}
                  aria-expanded={isExpanded}
                  onClick={(e) => {
                    // A portaled descendant (an Action menu item, the Reason popover) bubbles here through the React tree but is not in the row.
                    if (!e.currentTarget.contains(e.target as Node)) return
                    // A click on a child interactive (link, button, the Remarks box) never toggles the row.
                    if ((e.target as HTMLElement).closest('button,a,input,textarea,label,[role="button"]')) return
                    toggle()
                  }}
                  onKeyDown={(e) => {
                    if (!e.currentTarget.contains(e.target as Node)) return
                    if (e.key !== 'Enter' && e.key !== ' ') return
                    if ((e.target as HTMLElement).closest('button,a,input,textarea,label,[role="button"]')) return
                    e.preventDefault()
                    toggle()
                  }}
                >
                  {/* Status — the returned line sits under the pill. */}
                  <td className="px-2 py-2.5">
                    <StateCell row={row} state={state} hidePlacement={canEdit && !!row.placementReviewHref} />
                  </td>

                  {/* Guard — name link + code; wraps between words only. */}
                  <td className="px-1.5 py-2.5">
                    <Link
                      href={`${GUARD_PROFILE_BASE}/${row.guardId}`}
                      className={cn('block text-sm font-medium text-blue-700 hover:text-blue-900 hover:underline leading-tight', TAP_MD)}
                    >
                      {row.guardName}
                    </Link>
                    {row.guardCode && (
                      <p className="font-mono text-xs text-gray-500 mt-0.5">{row.guardCode}</p>
                    )}
                  </td>

                  {/* Route — home → borrowing. */}
                  <td className="px-2 py-2.5">
                    <span className="inline-flex items-center gap-1 text-sm text-gray-700 flex-wrap">
                      <span className="font-medium">{row.homeName}</span>
                      <ArrowRight size={12} className="text-gray-400 shrink-0" />
                      <span className="font-medium text-sky-700">{row.borrowingName}</span>
                    </span>
                    <HomeClosedChip row={row} />
                  </td>

                  {/* Dates — out date, due-back date and the countdown in ONE cell (owner 2026-12-01). */}
                  <td className="px-2 py-2.5 text-xs text-gray-700">
                    {/* The label sits above the date so the longest date ("Sep 30, 2026") never has to fit beside it. */}
                    <div><span className="block text-gray-500">Out</span><span className="whitespace-nowrap">{fmtDate(row.outDate)}</span></div>
                    <div className="mt-0.5"><span className="block text-gray-500">Due back</span><span className="whitespace-nowrap">{fmtDate(row.expectedReturn)}</span></div>
                    <div className="mt-1"><CountdownBadge row={row} today={today} /></div>
                  </td>

                  <td className="px-2 py-2.5">
                    <ReasonCell text={row.notes} />
                  </td>

                  {/* Remarks (editable reviewer notes) */}
                  <td className="px-2 py-2.5">
                    {row.id && canEdit ? (
                      <RemarksCell rowId={row.id} initial={row.reviewerNotes} fitColumn />
                    ) : row.reviewerNotes ? (
                      <ReasonCell text={row.reviewerNotes} />
                    ) : (
                      <span className="text-xs text-gray-400">—</span>
                    )}
                  </td>

                  {/* Coverage — today badge + Relievers/MDDBDO (borrowing detachment) */}
                  <td className="px-2 py-2.5">
                    <CoverageCell relievers={row.relievers} pooledWith={row.pooledWith} />
                  </td>

                  {/* Actions: ONE main button (Return now / Review placement), Action ··· and Details ▾; the loan's extra lines below. */}
                  <td className="px-2 py-2.5 whitespace-normal">
                    <RowActions
                      row={row}
                      today={today}
                      variant="table"
                      details={{ open: isExpanded, onToggle: toggle, controlsId: detailsId }}
                      actionError={actionError[row.id]}
                      notice={notices[row.id]}
                      onError={onError}
                      onNotice={onNotice}
                      canEdit={canEdit}
                      isSuperAdmin={isSuperAdmin}
                      safeRefresh={safeRefresh}
                    />
                  </td>
                </tr>
                {isExpanded && (
                  <tr id={detailsId} className="bg-gray-50">
                    <td colSpan={COL_WIDTHS.length} className="p-0">
                      <div className="flex flex-wrap items-center gap-x-6 gap-y-1 border-l-2 border-l-blue-300 px-4 py-3 text-sm text-gray-700">
                        <span>
                          Filed by {row.submittedByName ?? '—'}
                          {row.createdAt && <> · <PhtDateTime value={row.createdAt} preset="medium" /></>}
                        </span>
                        {!row.returnedAt && row.homeClosed && (
                          <span className="text-amber-800">
                            {row.homeName} has closed{row.homeClosed.endDate ? <> on <PhtDate ymd={row.homeClosed.endDate} /></> : ''}. Return now will offer to return the guard without a store.
                          </span>
                        )}
                        <Link href={`${REPORT_BASE}/${row.id}`} className={cn('text-blue-700 hover:underline', TAP_MD, 'inline-flex items-center')}>
                          View full report
                        </Link>
                      </div>
                    </td>
                  </tr>
                )}
              </Fragment>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

// ── Cards view ────────────────────────────────────────────────────────────────

const DETAIL_LINK = cn('inline-flex items-center text-blue-700 hover:underline', TAP_ALWAYS)

function DetailItem({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-gray-500">{label}</dt>
      <dd className="min-w-0 text-gray-900">{children}</dd>
    </>
  )
}

/** A detachment name, linked to its page when the id is known. */
function DetLink({ id, name }: { id: string | null | undefined; name: string }) {
  return id ? <Link href={`${DETACHMENT_BASE}/${id}`} className={DETAIL_LINK}>{name}</Link> : <span>{name}</span>
}

/** Everything the phone card's face leaves out (design §10.2), at least what the old card showed. Rendered only while open. */
function BorrowedCardDetails({ row, today, canEdit, id, onRemarksFailed, onRemarksSaved }: { row: BorrowedRow; today: string; canEdit: boolean; id: string; onRemarksFailed: (msg: string) => void; onRemarksSaved: () => void }) {
  return (
    <div
      role="region"
      id={id}
      aria-label={`Details for ${row.guardName}`}
      // Card-scoped lift: shared cells (the Reason / Remarks / coverage help buttons) are smaller than 44 px; every nested target reaches it from here.
      className="space-y-3 text-sm [&_a]:inline-flex [&_a]:items-center [&_a]:min-h-11 [&_a]:min-w-11 [&_button]:min-h-11 [&_button]:min-w-11"
    >
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        <DetailItem label="Route">
          <span className="inline-flex flex-wrap items-center gap-x-1.5">
            <DetLink id={row.homeDetId} name={row.homeName} />
            <ArrowRight size={12} className="text-gray-400 shrink-0" aria-hidden />
            <DetLink id={row.borrowingDetId} name={row.borrowingName} />
          </span>
          <HomeClosedChip row={row} />
        </DetailItem>
        <DetailItem label="Out since">{fmtDate(row.outDate)}</DetailItem>
        <DetailItem label="Due back">
          <span className="inline-flex flex-wrap items-center gap-x-2">
            <span>{fmtDate(row.expectedReturn)}</span>
            <CountdownBadge row={row} today={today} />
          </span>
        </DetailItem>
        {row.returnedAt && (
          <DetailItem label="Returned"><ReturnedLine row={row} /></DetailItem>
        )}
        <DetailItem label="Coverage">
          <CoverageCell relievers={row.relievers} pooledWith={row.pooledWith} />
        </DetailItem>
        {row.notes && (
          <DetailItem label="Reason"><ReasonCell text={row.notes} /></DetailItem>
        )}
        <DetailItem label="Remarks">
          {row.id && canEdit ? (
            <RemarksCell rowId={row.id} initial={row.reviewerNotes} onUnmountedFailure={onRemarksFailed} onSaved={onRemarksSaved} />
          ) : row.reviewerNotes ? (
            <ReasonCell text={row.reviewerNotes} />
          ) : (
            <span className="text-xs text-gray-400">—</span>
          )}
        </DetailItem>
        <DetailItem label="Filed by">
          {row.submittedByName ?? '—'}
          {row.createdAt && <> · <PhtDateTime value={row.createdAt} preset="medium" /></>}
        </DetailItem>
        <DetailItem label="Report">
          <Link href={`${REPORT_BASE}/${row.id}`} className={DETAIL_LINK}>View full report</Link>
        </DetailItem>
      </dl>
    </div>
  )
}

function BorrowedCard({
  row,
  today,
  actionError,
  notice,
  onError,
  onNotice,
  onRemarksFailed,
  getRemarksToken,
  onRemarksSaved,
  canEdit,
  isSuperAdmin,
  safeRefresh,
}: {
  row: BorrowedRow
  today: string
  actionError: string | undefined
  notice: string | undefined
  onError: (id: string, msg: string) => void
  onNotice: (id: string, msg: string) => void
  onRemarksFailed: (id: string, msg: string) => void
  getRemarksToken: (id: string) => symbol | null
  onRemarksSaved: (id: string, token: symbol | null) => void
  canEdit: boolean
  isSuperAdmin: boolean
  safeRefresh: SafeRefresh
}) {
  const [open, setOpen] = useState(false)
  // The failure on this row's line as of this render: a save started now (its callback is made in this render) can clear only this one, never a later failure, and a remounted card still holds the view's token.
  const remarksToken = getRemarksToken(row.id)
  const state = deriveBorrowedState(
    { returned_at: row.returnedAt, expected_return: row.expectedReturn },
    today,
  )
  const detailsId = `gm-card-details-${row.id}`
  // The one status chip that changes what to do: Overdue, Returned, else Home store closed (never more than two chips on the face).
  const statusChip = state === 'overdue'
    ? <span className="inline-block rounded-full px-2 py-0.5 text-xs font-medium bg-red-100 text-red-700">Overdue</span>
    : state === 'returned'
      ? <span className="inline-block rounded-full px-2 py-0.5 text-xs font-medium bg-gray-100 text-gray-700">Returned</span>
      : row.homeClosed
        ? <ClosedStoreChip label="Home store closed" endDate={null} definition={`${row.homeName} has closed. Return now will offer to return the guard without a store.`} />
        : null
  // The ONE fact line (plain text, no links).
  const fact = row.returnedAt
    ? <>Was at {row.borrowingName} · returned <PhtDate instant={row.returnedAt} month="short" /></>
    : row.expectedReturn
      ? `At ${row.borrowingName} · due back ${fmtLongDate(row.expectedReturn)}`
      : `At ${row.borrowingName} · no return date`
  return (
    <article
      aria-label={row.guardName}
      onClick={(e) => {
        // A portaled descendant (an Action menu item, the Reason popover) bubbles here through the React tree but is not in the card.
        if (!e.currentTarget.contains(e.target as Node)) return
        // Links, buttons, inputs and the open Details region never toggle the card.
        if ((e.target as HTMLElement).closest('button,a,input,textarea,label,[role="button"],[role="region"]')) return
        setOpen((v) => !v)
      }}
      className={cn('rounded-lg border border-gray-200 bg-white p-3 space-y-1.5', TAP_ALWAYS)}
    >
      {/* flex-wrap: after a long name the code drops to its own 16 px line (the 200 px card-face budget). */}
      <div className="flex min-w-0 flex-wrap items-center gap-x-2">
        <Link
          href={`${GUARD_PROFILE_BASE}/${row.guardId}`}
          className={cn('text-[15px] font-semibold text-blue-700 hover:text-blue-900 hover:underline', TAP_ALWAYS, 'inline-flex items-center')}
        >
          {row.guardName}
        </Link>
        {row.guardCode && <span className="font-mono text-xs text-gray-500">{row.guardCode}</span>}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <MovementChip type="on_duty_borrowed" />
        {statusChip}
      </div>

      <p className="text-xs text-gray-600">{fact}</p>

      <RowActions
        row={row}
        today={today}
        variant="card"
        details={{ open, onToggle: () => setOpen((v) => !v), controlsId: detailsId }}
        actionError={actionError}
        notice={notice}
        onError={onError}
        onNotice={onNotice}
        canEdit={canEdit}
        isSuperAdmin={isSuperAdmin}
        safeRefresh={safeRefresh}
      />

      {open && (
        <div className="border-t border-gray-100 pt-2">
          <BorrowedCardDetails row={row} today={today} canEdit={canEdit} id={detailsId} onRemarksFailed={(msg) => onRemarksFailed(row.id, msg)} onRemarksSaved={() => onRemarksSaved(row.id, remarksToken)} />
        </div>
      )}
    </article>
  )
}

function CardsView({
  rows,
  today,
  actionError,
  notices,
  onError,
  onNotice,
  onRemarksFailed,
  getRemarksToken,
  onRemarksSaved,
  canEdit,
  isSuperAdmin,
  cols,
  safeRefresh,
}: {
  rows: BorrowedRow[]
  today: string
  actionError: Record<string, string>
  notices: Record<string, string>
  onError: (id: string, msg: string) => void
  onNotice: (id: string, msg: string) => void
  onRemarksFailed: (id: string, msg: string) => void
  getRemarksToken: (id: string) => symbol | null
  onRemarksSaved: (id: string, token: symbol | null) => void
  canEdit: boolean
  isSuperAdmin: boolean
  cols: CardCols
  safeRefresh: SafeRefresh
}) {
  return (
    <div className={`grid grid-cols-1 ${CARD_GRID_CLASS[cols]} items-start gap-2 ${cols > 1 ? '' : 'md:max-w-4xl'}`}>
      {rows.map((row) => (
        <BorrowedCard
          key={row.id}
          row={row}
          today={today}
          actionError={actionError[row.id]}
          notice={notices[row.id]}
          onError={onError}
          onNotice={onNotice}
          onRemarksFailed={onRemarksFailed}
          getRemarksToken={getRemarksToken}
          onRemarksSaved={onRemarksSaved}
          canEdit={canEdit}
          isSuperAdmin={isSuperAdmin}
          safeRefresh={safeRefresh}
        />
      ))}
    </div>
  )
}

// ── Main view ─────────────────────────────────────────────────────────────────

export default function BorrowedView({
  rows,
  today,
  filter,
  search = '',
  isSuperAdmin = false,
  canEdit = false,
}: {
  rows: BorrowedRow[]
  today: string
  /** The explicit `?filter=` bucket, or undefined when the URL has none: the view then opens on Overdue when it has rows, else Active.
   *  An explicit value always wins (Out Guards' "N borrowed guards overdue" link). */
  filter?: FilterType
  /** Free-text name/code search (URL `q`, applied by GuardMovementFilterControls).
   *  Applied here as a client-side, case-insensitive substring filter over
   *  guardName + guardCode. The det filter is already applied SERVER-SIDE, so
   *  rows arrive pre-filtered by borrowing detachment — do NOT re-filter det here. */
  search?: string
  /** Whether the current user has super-admin privileges (drives Delete action). */
  isSuperAdmin?: boolean
  /** Whether the current user may edit movements in the deployment section. */
  canEdit?: boolean
}) {
  const { writeParams } = useUrlParams()
  // Phones ALWAYS get cards and no toggle; the saved desktop choice is never overwritten (useListView).
  const { view, setView, isPhone } = useListView('borrowed-view')
  const [cols, setCols] = useCardColumns('gm:cols:borrowed')
  const [actionError, setActionError] = useState<Record<string, string>>({})
  // Rows whose return closed the loan WITHOUT moving the guard (O24); kept by loan id so the row still says so wherever it lands after the repaint.
  const [notices, setNotices] = useState<Record<string, string>>({})
  const [page, setPage] = useState(1)
  // ONE recovery refresh for the whole view, passed down to the row dialogs: they unmount with their row (filter / page / view / search change),
  // which would drop a pending probe and its armed online retry (R4-F1).
  const safeRefresh = useSafeRefresh()

  // Apply the name/code search first so both the bucket counts and the visible
  // rows reflect it. The det filter is already applied server-side (rows arrive
  // pre-filtered by borrowing detachment) — only search is applied client-side.
  const needle = search.trim().toLowerCase()
  const searchFiltered = needle
    ? rows.filter(
        (r) =>
          r.guardName.toLowerCase().includes(needle) ||
          r.guardCode.toLowerCase().includes(needle),
      )
    : rows

  // Pre-compute per-bucket counts for the filter chips (search-aware).
  const counts: Record<FilterType, number> = { active: 0, overdue: 0, returned: 0, all: 0 }
  for (const r of searchFiltered) {
    const state = deriveBorrowedState(
      { returned_at: r.returnedAt, expected_return: r.expectedReturn },
      today,
    )
    counts[state] += 1
    counts.all += 1
  }

  // No ?filter= in the URL: open on the loans that need action (Overdue) when there are any, else Active.
  const activeFilter: FilterType = filter ?? (counts.overdue > 0 ? 'overdue' : 'active')

  function setFilter(f: FilterType) {
    // Preserve any active q/det params on the URL when switching buckets.
    writeParams((next) => {
      next.set('filter', f)
    }, { push: true })
    setPage(1)
  }

  // Rows whose error line a Remarks save left after its box closed, with the token of that failure. Ownership lives here, not per card instance, because the table rows and every card instance report through this same view (two actions can show the same text, so it is not compared by text): any other report drops the entry, and a save clears the line only while its own failure's token is still the stored one, so neither another action's message nor a newer card's failure is taken down.
  const remarksOwned = useRef<Map<string, symbol>>(new Map())

  function handleError(id: string, msg: string) {
    remarksOwned.current.delete(id)
    setActionError((prev) => ({ ...prev, [id]: msg }))
  }

  function handleRemarksFailed(id: string, msg: string) {
    setActionError((prev) => ({ ...prev, [id]: msg }))
    remarksOwned.current.set(id, Symbol('remarks-failure'))
  }

  function getRemarksToken(id: string): symbol | null {
    return remarksOwned.current.get(id) ?? null
  }

  function handleRemarksSaved(id: string, token: symbol | null) {
    if (token === null || remarksOwned.current.get(id) !== token) return
    remarksOwned.current.delete(id)
    setActionError((prev) => {
      if (!(id in prev)) return prev
      const { [id]: _cleared, ...rest } = prev
      return rest
    })
  }

  function handleNotice(id: string, msg: string) {
    remarksOwned.current.delete(id)
    setNotices((prev) => ({ ...prev, [id]: msg }))
    setActionError((prev) => {
      if (!(id in prev)) return prev
      const { [id]: _cleared, ...rest } = prev
      return rest
    })
  }

  // Client-side filter by derived state, combined (AND) with the search filter.
  const filtered = searchFiltered.filter((r) => {
    const state = deriveBorrowedState(
      { returned_at: r.returnedAt, expected_return: r.expectedReturn },
      today,
    )
    return activeFilter === 'all' || state === activeFilter
  })

  const totalPages = Math.ceil(filtered.length / PAGE_SIZE)
  // Clamp the page so a narrowing search never strands the user on an empty page.
  const safePage = Math.min(page, Math.max(1, totalPages))
  const pageRows = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE)

  return (
    <div className="space-y-4">
      {/* Header bar: filter chips (left) + column switch + view toggle (right, desktop only) */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <GroupFilterChips
          label="Which loans"
          chips={FILTERS.map((f) => ({ key: f, label: FILTER_LABELS[f], count: counts[f] }))}
          selected={activeFilter}
          onSelect={setFilter}
        />
        {!isPhone && (
          <div className="flex items-center gap-2">
            {view === 'cards' && <CardColumnsControl value={cols} onChange={setCols} />}
            <ViewToggle view={view} onChange={setView} />
          </div>
        )}
      </div>

      {/* Content */}
      {filtered.length === 0 ? (
        <EmptyState filter={activeFilter} search={search} />
      ) : (
        <>
          {view === 'table' ? (
            <TableView
              rows={pageRows}
              today={today}
              actionError={actionError}
              notices={notices}
              onError={handleError}
              onNotice={handleNotice}
              canEdit={canEdit}
              isSuperAdmin={isSuperAdmin}
              safeRefresh={safeRefresh}
            />
          ) : (
            <CardsView
              rows={pageRows}
              today={today}
              actionError={actionError}
              notices={notices}
              onError={handleError}
              onNotice={handleNotice}
              onRemarksFailed={handleRemarksFailed}
              getRemarksToken={getRemarksToken}
              onRemarksSaved={handleRemarksSaved}
              canEdit={canEdit}
              isSuperAdmin={isSuperAdmin}
              cols={cols}
              safeRefresh={safeRefresh}
            />
          )}

          <Pagination
            page={safePage}
            totalPages={totalPages}
            total={filtered.length}
            onPage={setPage}
          />
        </>
      )}
    </div>
  )
}
