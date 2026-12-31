'use client'

import { useState, useTransition } from 'react'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { saveDutyShift } from '@/app/dashboard/admin/master-lists/stores/duty-actions'
import { dutyWindowError, hoursBetween } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

interface Props {
  detachmentId: string
  detachmentName: string
  shift: 'ds' | 'ns'
  currentStart: string | null
  currentEnd: string | null
  // Kept on the props for backwards compatibility with call sites, but no
  // longer changes the save path — SAs now save directly through
  // `saveDutyShift`, which is gated by the broadened SA RLS / RPC. The
  // proof-photo + admin-approval flow was removed because the manpower /
  // manhour-deviation pages already save directly, and asking the SA for
  // proof here only created UX inconsistency.
  viewerIsAdmin?: boolean
  userId?: string
  /** Hours the guard order says for this shift; shown next to what is typed. Never blocks a save. */
  orderHours?: number | null
  /** 'phone' = bottom sheet; otherwise a centred box. */
  layout?: 'phone' | 'laptop'
  onClose: () => void
  onSaved?: () => void
}

// Trim a time-with-seconds value down to HH:MM so it pre-fills <input type="time">.
function trim(t: string | null): string {
  if (!t) return ''
  return t.length >= 5 ? t.slice(0, 5) : t
}

export default function EditShiftTimesModal({
  detachmentId,
  detachmentName,
  shift,
  currentStart,
  currentEnd,
  orderHours,
  layout = 'laptop',
  onClose,
  onSaved,
}: Props) {
  const safeRefresh = useSafeRefresh()
  const [start, setStart] = useState(trim(currentStart))
  const [end, setEnd] = useState(trim(currentEnd))
  const [error, setError] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()
  const [confirmClear, setConfirmClear] = useState(false)

  const shiftLabel = shift === 'ds' ? 'Day shift' : 'Night shift'
  const dirty = start !== trim(currentStart) || end !== trim(currentEnd)
  const canSubmit = dirty

  function handleSave() {
    setError(null)
    if (!start || !end) {
      setError('Pick both start and end times.')
      return
    }
    const windowErr = dutyWindowError(start, end)
    if (windowErr) {
      setError(windowErr)
      return
    }
    persist(start, end)
  }

  // Save and Clear share one path: both times, or both empty.
  function persist(nextStart: string | null, nextEnd: string | null) {
    setError(null)
    startTransition(async () => {
      // The try wraps ONLY the action await (same as MovementPanel): a throw in the parent's onSaved / onClose
      // comes after a completed save, so it must not read "Save failed" or repaint a second time.
      try {
        // revalidate:false — the safe refresh below is the ONE repaint (one render per click).
        // A rejection can follow a committed write (response lost), so the catch repaints too — still once per click.
        await saveDutyShift(detachmentId, shift, nextStart, nextEnd, { revalidate: false })
        // The action returned: the server answered, so a stale connection-lost toast goes (h34); the refresh below covers anything owed.
        noteServerReached()
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'edit-shift-times:save')
        // Never the raw message: saveDutyShift throws on EVERY failure and production redacts it.
        setError(actionFailureText(e, 'Save failed — check your connection and try again.'))
        if (!isSignedOutRejection(e)) void safeRefresh() // probes first: an unreachable server shows the connection toast instead of hard-reloading the page
        setConfirmClear(false) // the failure reads in the box behind the confirm
        return
      }
      // finally: a throwing onSaved still gets its one refresh and the close, and the throw itself is not hidden.
      try {
        onSaved?.()
      } finally {
        void safeRefresh() // the modal closes right after: nothing stays locked, so it is not awaited
        onClose()
      }
    })
  }

  const typed = start && end ? hoursBetween(start, end) : null
  const heading = (
    <>
      <span className="block text-xs font-semibold text-gray-500 uppercase tracking-wide">{detachmentName}</span>
      <span className="block text-base font-semibold text-gray-900 mt-0.5">Edit {shiftLabel} Times</span>
    </>
  )
  const body = (
    <>
      <div
        className="px-5 py-4 space-y-4"
        onKeyDown={(e) => { if (e.key === 'Enter' && e.target instanceof HTMLInputElement) { e.preventDefault(); e.stopPropagation(); handleSave() } }}
      >
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">Start</label>
            <input
              type="time"
              value={start}
              onChange={(e) => setStart(e.target.value)}
              disabled={isPending}
              required
              className={`${TAP_MD} w-full border border-gray-300 rounded-md px-2 py-1.5 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-60`}
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">End</label>
            <input
              type="time"
              value={end}
              onChange={(e) => setEnd(e.target.value)}
              disabled={isPending}
              required
              className={`${TAP_MD} w-full border border-gray-300 rounded-md px-2 py-1.5 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-60`}
            />
          </div>
        </div>

        {orderHours != null && (
          <div className="text-sm text-foreground">
            <p>The order says {orderHours} h.</p>
            {typed != null && (typed === orderHours
              ? <p>These hours are {typed} h.</p>
              : (
                <p role="status" className="mt-1 rounded-md bg-warning-bg px-2 py-1.5 text-warning-fg">
                  These hours are {typed} h, the order says {orderHours} h.{!dutyWindowError(start, end) && ' You can still save.'}
                </p>
              ))}
          </div>
        )}

        <p className="text-xs text-gray-500 leading-snug">
          Changing these times records an audit entry (who, when, old value) on the detachment master list.
        </p>

        {error && (
          <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-md px-2 py-1.5">
            {error}
          </p>
        )}

        <div className="flex gap-2 pt-2 border-t border-gray-100">
          <button
            type="button"
            onClick={handleSave}
            disabled={isPending || !canSubmit}
            className={`${TAP_MD} flex-1 inline-flex items-center justify-center gap-1.5 px-4 py-2 bg-blue-600 text-white text-sm font-medium rounded-lg hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed`}
          >
            {isPending && (
              <span className="inline-block h-3 w-3 rounded-full border-2 border-white border-t-transparent animate-spin" />
            )}
            {isPending ? 'Saving…' : 'Save'}
          </button>
          <button
            type="button"
            onClick={onClose}
            disabled={isPending}
            className={`${TAP_MD} px-4 py-2 text-sm text-gray-600 rounded-lg hover:bg-gray-100 disabled:opacity-50`}
          >
            Cancel
          </button>
          {(currentStart || currentEnd) && (
            <button
              type="button"
              onClick={() => setConfirmClear(true)}
              disabled={isPending}
              className={`${TAP_MD} px-4 py-2 text-sm text-destructive rounded-lg hover:bg-danger-bg disabled:opacity-50`}
            >
              Clear
            </button>
          )}
        </div>
      </div>
      <ConfirmActionDialog
        open={confirmClear}
        onOpenChange={setConfirmClear}
        title={`Clear the ${shiftLabel.toLowerCase()} hours?`}
        description={`${detachmentName} will have no ${shiftLabel.toLowerCase()} hours until someone sets them again.`}
        confirmLabel="Clear hours"
        confirmVariant="destructive"
        pendingLabel="Clearing…"
        pending={isPending}
        onConfirm={() => persist(null, null)}
      />
    </>
  )

  // Escape, the backdrop and the close button: ignored while a save is in flight.
  const onOpenChange = (open: boolean) => { if (!open && !isPending) onClose() }
  return layout === 'phone' ? (
    <Sheet open onOpenChange={onOpenChange}>
      <SheetContent side="bottom" aria-describedby={undefined} className="max-h-[90dvh] gap-0 overflow-y-auto rounded-t-2xl">
        <SheetHeader className="border-b pr-16"><SheetTitle className="break-words">{heading}</SheetTitle></SheetHeader>
        {body}
      </SheetContent>
    </Sheet>
  ) : (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent aria-describedby={undefined} className="max-h-[90dvh] gap-0 overflow-y-auto p-0 sm:max-w-sm">
        <DialogHeader className="border-b border-gray-100 px-5 pt-4 pb-3 pr-16 text-left"><DialogTitle className="break-words">{heading}</DialogTitle></DialogHeader>
        {body}
      </DialogContent>
    </Dialog>
  )
}
