'use client'

import { useEffect, useId, useRef, useState, useTransition } from 'react'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { editDtrEntry, createDtrEntry, confirmDtrEntry, unconfirmDtrEntry, deleteDtrEntry } from '@/lib/dtr-actions'
import { isNonWorkingStatus } from '@/lib/dtr/hours'
import { OWN_DTR_RECORD_NOTICE } from '@/lib/dtr/own-record-text'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { isTopFocusTrap, useFocusTrap } from '@/lib/use-focus-trap'
import CellComplianceSection from './CellComplianceSection'
import type { DtrSoundoffSurface } from './SoundoffCellCard'

export type ReasonCode =
  | 'no_soundoff_submitted'
  | 'incorrect_soundoff_data'
  | 'schedule_change'
  | 'absence_no_show'
  | 'duplicate_or_system_error'
  | 'other'

export const REASON_OPTIONS: { code: ReasonCode; label: string }[] = [
  { code: 'no_soundoff_submitted', label: 'No sound-off submitted (guard worked but didn\'t report)' },
  { code: 'incorrect_soundoff_data', label: 'Incorrect sound-off data (wrong time, store, or shift)' },
  { code: 'schedule_change', label: 'Schedule / assignment change (reassignment, coverage, swap)' },
  { code: 'absence_no_show', label: 'Absence / no-show' },
  { code: 'duplicate_or_system_error', label: 'Duplicate or system error' },
  { code: 'other', label: 'Other (specify below)' },
]

type EditTarget =
  | {
      mode: 'edit'
      entryId: string
      /** The post + store + status the dialog showed: Confirm is refused if the cell is no longer that. */
      detachmentId: string | null
      /** The grid cell's guard (the DTR grid passes it; the compliance section needs it). */
      guardId?: string
      storeId: string | null
      timeIn: string | null
      timeOut: string | null
      editedAt: string | null
      rev: number | null
      guardName: string
      workDate: string
      currentHours: number | null
      currentStatus: string
      currentShift?: 'DS' | 'NS' | null
      currentConfirmed?: boolean
      currentManuallyEdited?: boolean
    }
  | {
      mode: 'create'
      guardId: string
      guardName: string
      detachmentId: string
      workDate: string
      /** The shift the Shift select starts on (the DMC section the cell was clicked in). DS when omitted. */
      shift?: 'DS' | 'NS'
    }

export default function EditCellModal({
  target,
  revalidatePath,
  onClose,
  ownRecord = false,
  complianceSurface,
}: {
  target: EditTarget
  revalidatePath: string
  onClose: (refresh: boolean) => void
  /** The cell is on the viewer's own employee record (a non-admin): the server refuses every write here (#3259), so the form and its buttons are not shown. */
  ownRecord?: boolean
  /** McDonald's DTR page only: edit mode (a cell with an entry but no sound-off) also shows the lazy "Store & compliance" section, which is where e.g. "SA-corrected with no sound-off" surfaces. */
  complianceSurface?: DtrSoundoffSurface
}) {
  const safeRefresh = useSafeRefresh()
  const [hours, setHours] = useState<string>(
    target.mode === 'edit' ? (target.currentHours?.toString() ?? '') : '12',
  )
  const [status, setStatus] = useState<'present' | 'absent' | 'day_off'>(
    target.mode === 'edit'
      ? (['present', 'absent', 'day_off'].includes(target.currentStatus)
          ? (target.currentStatus as 'present' | 'absent' | 'day_off')
          : 'present')
      : 'present',
  )
  const [reasonCode, setReasonCode] = useState<ReasonCode>(
    target.mode === 'create' ? 'no_soundoff_submitted' : 'incorrect_soundoff_data',
  )
  const [shift, setShift] = useState<'DS' | 'NS'>(
    (target.mode === 'edit' ? target.currentShift : target.shift) === 'NS' ? 'NS' : 'DS',
  )
  const [reasonDetail, setReasonDetail] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()
  const [deleteOpen, setDeleteOpen] = useState(false)

  // Dialog landmarks, focus trap and Escape follow DarConflictPanel: Escape takes the same pure-close path as Close / Cancel, is ignored while a write is in
  // flight, and is ignored when it already dismissed the delete confirmation above this modal (that one is not a trap, so e.defaultPrevented says so).
  const titleId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)
  useFocusTrap(true, dialogRef)
  const pendingRef = useRef(isPending)
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    pendingRef.current = isPending
    onCloseRef.current = onClose
  })
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key !== 'Escape' || e.defaultPrevented || pendingRef.current) return
      if (!isTopFocusTrap(dialogRef.current)) return
      onCloseRef.current(false)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  // The confirmed delete. isPending (the modal's one transition) covers it: every action button
  // here is disabled while it runs, so the dialog can only open while nothing is in flight.
  function runDelete() {
    if (target.mode !== 'edit') return
    const entryId = target.entryId
    setError(null)
    startTransition(async () => {
      try {
        const res = await deleteDtrEntry(entryId, revalidatePath)
        // The action returned (ok or a returned error): the server answered, so a stale connection-lost toast goes (h34).
        const owed = noteServerReached()
        if (res.error) {
          setError(res.error)
          toast.error(res.error)
          if (owed) void safeRefresh() // a returned error revalidated nothing: run the owed recovery refresh
        } else {
          toast.success('DTR entry deleted')
          onClose(true)
        }
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'dmc-cell:delete')
        // The call rejected, so the delete may have landed. The grid behind the modal renders from props:
        // refresh once so it shows the truth (the modal stays open, so a retry works).
        toast.error(actionFailureText(e, maybeDoneText('Delete', 'deleted')))
        if (!isSignedOutRejection(e)) void safeRefresh()
      } finally {
        setDeleteOpen(false)
      }
    })
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)

    if (reasonCode === 'other' && !reasonDetail.trim()) {
      setError('Please describe the reason.')
      return
    }

    // Only a Present cell carries hours. Absent/Day-off keep the hidden Hours
    // field's stale value out of the payload — sending it billed a no-show for
    // a full shift.
    const noDuty = isNonWorkingStatus(status)
    const hoursNum = noDuty ? 0 : parseFloat(hours)
    if (!noDuty && (isNaN(hoursNum) || hoursNum < 0 || hoursNum > 48)) {
      setError('Hours must be between 0 and 48.')
      return
    }

    startTransition(async () => {
      let result
      if (target.mode === 'create') {
        result = await createDtrEntry({
          guardId: target.guardId,
          detachmentId: target.detachmentId,
          workDate: target.workDate,
          hoursRendered: hoursNum,
          shift,
          reasonDetail: reasonDetail.trim() || undefined,
        }, revalidatePath)
      } else {
        result = await editDtrEntry({
          entryId: target.entryId,
          hoursRendered: noDuty ? null : hoursNum,
          status,
          reasonCode,
          reasonDetail: reasonDetail.trim() || null,
          shift: status === 'present' ? shift : null,
        }, revalidatePath)
      }

      if (result.error) {
        setError(result.error)
      } else {
        onClose(true)
      }
    })
  }

  if (ownRecord) {
    return (
      <div
        // tap-ok: full-screen backdrop — click-anywhere-to-close, not a discrete tap target
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
        onClick={() => onClose(false)}
      >
        <div
          ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={titleId}
          className="bg-white outline-none rounded-xl shadow-xl w-full max-w-lg" onClick={(e) => e.stopPropagation()}
        >
          <div className="px-6 py-4 border-b border-border">
            <h2 id={titleId} className="text-lg font-semibold text-foreground">{target.mode === 'create' ? 'Add missing DTR entry' : 'DTR entry'}</h2>
            <p className="text-sm text-muted-foreground mt-1">{target.guardName} · {target.workDate}</p>
          </div>
          <p className="px-6 py-4 text-sm text-muted-foreground">{OWN_DTR_RECORD_NOTICE}</p>
          <div className="px-6 py-3 border-t border-border flex justify-end bg-muted rounded-b-xl">
            <button
              type="button"
              autoFocus
              onClick={() => onClose(false)}
              className={`${TAP_MD} text-sm px-4 py-1.5 rounded-lg border border-border bg-white hover:bg-muted text-foreground`}
            >
              Close
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div
      // tap-ok: full-screen backdrop — click-anywhere-to-close, not a discrete tap target
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={() => onClose(false)}
    >
      <div
        ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={titleId}
        className={`bg-white outline-none rounded-xl shadow-xl w-full max-w-lg${complianceSurface ? ' max-h-[90dvh] overflow-y-auto' : ''}`}
        onClick={(e) => e.stopPropagation()}
      >
        <form onSubmit={handleSubmit}>
          <div className="px-6 py-4 border-b border-gray-200">
            <h2 id={titleId} className="text-lg font-semibold text-gray-900">
              {target.mode === 'create' ? 'Add missing DTR entry' : 'Edit DTR entry'}
            </h2>
            <p className="text-sm text-gray-500 mt-1">
              {target.guardName} · {target.workDate}
            </p>
          </div>

          {complianceSurface && target.mode === 'edit' && target.detachmentId && target.guardId && (
            <CellComplianceSection surface={complianceSurface} detachmentId={target.detachmentId} guardId={target.guardId} date={target.workDate} />
          )}

          <div className="px-6 py-4 space-y-4">
            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Status</label>
              <select
                value={status}
                onChange={(e) => setStatus(e.target.value as 'present' | 'absent' | 'day_off')}
                className={`${TAP_SELECT_MD} w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500`}
              >
                <option value="present">Present (rendered duty)</option>
                <option value="day_off">Day-off</option>
                <option value="absent">Absent</option>
              </select>
            </div>

            {status === 'present' && (
              <>
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Hours rendered</label>
                  <input
                    type="number"
                    step="0.25"
                    min="0"
                    max="48"
                    value={hours}
                    onChange={(e) => setHours(e.target.value)}
                    className={`${TAP_MD} w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500`}
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Shift</label>
                  <select
                    value={shift}
                    onChange={(e) => setShift(e.target.value as 'DS' | 'NS')}
                    className={`${TAP_SELECT_MD} w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500`}
                  >
                    <option value="DS">Day Shift (DS)</option>
                    <option value="NS">Night Shift (NS)</option>
                  </select>
                </div>
              </>
            )}

            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Reason</label>
              <select
                value={reasonCode}
                onChange={(e) => setReasonCode(e.target.value as ReasonCode)}
                className={`${TAP_SELECT_MD} w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500`}
                disabled={target.mode === 'create'}
              >
                {REASON_OPTIONS.map((r) => (
                  <option key={r.code} value={r.code}>{r.label}</option>
                ))}
              </select>
              {target.mode === 'create' && (
                <p className="text-xs text-gray-500 mt-1">
                  New entries are logged with reason "No sound-off submitted".
                </p>
              )}
            </div>

            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">
                Details {reasonCode === 'other' && <span className="text-red-600">*</span>}
              </label>
              <textarea
                value={reasonDetail}
                onChange={(e) => setReasonDetail(e.target.value)}
                rows={2}
                placeholder="Optional context for the edit"
                className={`${TAP_MD} w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500`}
              />
            </div>

            {error && (
              <div className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
                {error}
              </div>
            )}
          </div>

          <div className="px-6 py-3 border-t border-gray-200 flex items-center justify-between gap-2 bg-gray-50 rounded-b-xl">
            <div className="flex gap-2">
              {target.mode === 'edit' && !target.currentConfirmed && (
                <button
                  type="button"
                  disabled={isPending}
                  onClick={() => {
                    setError(null)
                    startTransition(async () => {
                      const res = await confirmDtrEntry(target.entryId, revalidatePath, { detachmentId: target.detachmentId, storeId: target.storeId, status: target.currentStatus, timeIn: target.timeIn, timeOut: target.timeOut, hours: target.currentHours, editedAt: target.editedAt, rev: target.rev })
                      if (res.error) setError(res.error)
                      else onClose(true)
                    })
                  }}
                  className={`${TAP_MD} text-sm px-3 py-1.5 rounded-lg border border-green-300 bg-green-50 hover:bg-green-100 text-green-800 font-medium`}
                >
                  Confirm
                </button>
              )}
              {target.mode === 'edit' && target.currentConfirmed && (
                <button
                  type="button"
                  disabled={isPending}
                  onClick={() => {
                    setError(null)
                    startTransition(async () => {
                      const res = await unconfirmDtrEntry(target.entryId, revalidatePath)
                      if (res.error) setError(res.error)
                      else onClose(true)
                    })
                  }}
                  className={`${TAP_MD} text-sm px-3 py-1.5 rounded-lg border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-800`}
                >
                  Unconfirm
                </button>
              )}
              {target.mode === 'edit' && target.currentManuallyEdited && (
                <button
                  type="button"
                  disabled={isPending}
                  onClick={() => setDeleteOpen(true)}
                  className={`${TAP_MD} text-sm px-3 py-1.5 rounded-lg border border-red-200 bg-red-50 hover:bg-red-100 text-red-700`}
                >
                  Delete entry
                </button>
              )}
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => onClose(false)}
                className={`${TAP_MD} text-sm px-4 py-1.5 rounded-lg border border-gray-300 bg-white hover:bg-gray-100 text-gray-700`}
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isPending}
                className={`${TAP_MD} text-sm px-4 py-1.5 rounded-lg font-medium text-white disabled:opacity-50`}
                style={{ backgroundColor: '#0F172A' }}
              >
                {isPending ? 'Saving…' : target.mode === 'create' ? 'Add entry' : 'Save edit'}
              </button>
            </div>
          </div>
        </form>
        {/* Inside the stopPropagation panel: portal events bubble through the React tree, so a
            dialog mounted under the backdrop would let Cancel/Confirm/overlay clicks reach
            onClose(false) and dismiss this modal. */}
        <ConfirmActionDialog
          open={deleteOpen}
          onOpenChange={setDeleteOpen}
          title="Delete this DTR entry?"
          description="This cannot be undone."
          confirmLabel="Delete"
          pendingLabel="Deleting…"
          pending={isPending}
          onConfirm={runDelete}
        />
      </div>
    </div>
  )
}
