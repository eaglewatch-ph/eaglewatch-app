'use client'

import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { updateDetachmentStatus } from './actions'
import TerminationDateDialog from './TerminationDateDialog'
import ReactivateDialog from './ReactivateDialog'
import { showStatusChangedToast } from './status-undo-toast'
import { useToday } from '@/lib/datetime/today-context'
import { cn } from '@/lib/utils'
import { TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import type { DetachmentStatus } from '@/types/master-lists'
import { TERMINATION_COPY, type ReopenChoice } from '@/lib/detachments/termination'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

const STATUS_OPTIONS: { value: DetachmentStatus; label: string; bg: string }[] = [
  { value: 'operational', label: 'Operational', bg: 'bg-green-50 text-green-700' },
  { value: 'single_post', label: 'Single Post', bg: 'bg-blue-50 text-blue-700' },
  { value: 'terminated',  label: 'Terminated',  bg: 'bg-gray-100 text-gray-600' },
]

interface StatusDropdownProps {
  id: string
  name: string
  value: DetachmentStatus
  startDate: string | null
  endDate: string | null
  disabled?: boolean
}

export default function StatusDropdown({ id, name, value, startDate, endDate, disabled = false }: StatusDropdownProps) {
  const safeRefresh = useSafeRefresh()
  const today = useToday()
  const [shown, setShown] = useState<DetachmentStatus>(value)
  const [pending, setPending] = useState(false)
  const [dialog, setDialog] = useState<null | { kind: 'terminate' } | { kind: 'reactivate'; target: DetachmentStatus }>(null)
  const [dialogError, setDialogError] = useState<string | null>(null)
  useEffect(() => { setShown(value) }, [value])
  // A refresh owed while a dialog is open (fresh props must not wipe what is typed in it) waits for the close: skipIf is read live when the probe
  // settles, and the owed flag is cleared only by a refresh that actually ran.
  const dialogOpenRef = useRef(false)
  const refreshOwedRef = useRef(false)
  const settleOwedRefresh = () => {
    refreshOwedRef.current = true
    return safeRefresh({ skipIf: () => dialogOpenRef.current, onRefreshed: () => { refreshOwedRef.current = false } })
  }
  useEffect(() => {
    dialogOpenRef.current = dialog !== null
    if (dialog === null && refreshOwedRef.current) {
      void safeRefresh({ skipIf: () => dialogOpenRef.current, onRefreshed: () => { refreshOwedRef.current = false } })
    }
  }, [dialog, safeRefresh])

  async function run(target: DetachmentStatus, opts: { endDate?: string; reopen?: ReopenChoice }) {
    setPending(true); setDialogError(null)
    try {
      const r = await updateDetachmentStatus(id, target, { ...opts, expectedStatus: value })
      // The server answered. updateDetachmentStatus revalidates nothing (every caller refreshes): the ok path and the stale refusal repaint below,
      // so a refresh owed by an earlier rejected call only needs to run for the other returned errors.
      const refreshOwed = noteServerReached()
      if (!r.ok) {
        // Stale tab: the pill is showing a status another admin already changed — refresh so it self-heals
        // (other errors leave the page alone: nothing is out of date).
        if (r.error === TERMINATION_COPY.stale) { refreshOwedRef.current = false; void safeRefresh() }
        else if (refreshOwed) void settleOwedRefresh() // with a dialog open this waits for its close
        if (dialog) { setDialogError(r.error); return }
        toast.error(r.error); setShown(value); return
      }
      setDialog(null)
      refreshOwedRef.current = false // the refresh below covers any refresh owed
      const label = STATUS_OPTIONS.find((o) => o.value === target)?.label ?? target
      showStatusChangedToast(`“${name}” set to ${label}`, r.undoToken, () => void safeRefresh())
      void safeRefresh()
    } catch (err) {
      if (isNextRedirect(err)) return // navigating away — no toast
      addBreadcrumbLazy('action.rejected', 'detachments:status')
      // The call rejected (network drop, deploy, or a redacted server throw, which may have thrown after the write),
      // so the change may have landed. The pill reverts
      // to the last SERVER-CONFIRMED status (`value`) and the page is re-read once: if the change landed the new
      // `value` prop arrives and the effect above repaints it; if not, the reverted pill is already the truth.
      toast.error(actionFailureText(err, maybeDoneText('Status change', 'applied')))
      setDialog(null); setShown(value)
      // Awaited so `pending` (it disables the pill) holds until the refresh settles; the dialog is closed, but the guard still reads the live flag.
      if (!isSignedOutRejection(err)) await settleOwedRefresh()
    } finally {
      setPending(false)
    }
  }

  function onChange(target: DetachmentStatus) {
    setShown(target)
    if (target === 'terminated') { setDialogError(null); setDialog({ kind: 'terminate' }); return }
    if (value === 'terminated' && endDate) { setDialogError(null); setDialog({ kind: 'reactivate', target }); return }
    void run(target, {})
  }
  function cancel() { setDialog(null); setShown(value) }

  const option = STATUS_OPTIONS.find((o) => o.value === shown) ?? STATUS_OPTIONS[0]
  return (
    <>
      <select
        aria-label={`Status of ${name}`}
        value={shown}
        disabled={pending || disabled}
        onChange={(e) => onChange(e.target.value as DetachmentStatus)}
        className={cn(TAP_SELECT_MD, `text-base md:text-xs font-medium rounded-full px-3 py-1 border-0 cursor-pointer focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-50 disabled:cursor-not-allowed ${option.bg}`)}
      >
        {STATUS_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
      <TerminationDateDialog open={dialog?.kind === 'terminate'} storeLabel={name} storeId={id} startDate={startDate} today={today}
        busy={pending} error={dialogError} onCancel={cancel} onConfirm={(d) => void run('terminated', { endDate: d })} />
      <ReactivateDialog open={dialog?.kind === 'reactivate'} storeLabel={name} endDate={endDate} today={today}
        busy={pending} error={dialogError} onCancel={cancel}
        onConfirm={(c) => dialog?.kind === 'reactivate' && void run(dialog.target, { reopen: c })} />
    </>
  )
}
