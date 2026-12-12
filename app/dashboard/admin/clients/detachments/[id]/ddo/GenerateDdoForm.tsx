'use client'

import { useMemo, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { monthToPeriod } from '@/lib/ddo/format'
import { generateDetachmentDdo } from './actions'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { TAP_MD } from '@/lib/ui/tap-target'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { cn } from '@/lib/utils'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

export default function GenerateDdoForm({
  detachmentId, defaultIssueDate, defaultMonth, guardCount,
}: {
  detachmentId: string
  defaultIssueDate: string
  defaultMonth: string
  guardCount: number
}) {
  const [issueDate, setIssueDate] = useState(defaultIssueDate)
  const [month, setMonth] = useState(defaultMonth)
  const [error, setError] = useState('')
  const [pending, start] = useTransition()
  const [emptyShellOpen, setEmptyShellOpen] = useState(false)
  const router = useRouter()
  const safeRefresh = useSafeRefresh()

  const periodLabel = useMemo(() => {
    try { return monthToPeriod(month).label } catch { return '' }
  }, [month])

  function generate() {
    setError('')
    start(async () => {
      try {
        const res = await generateDetachmentDdo(detachmentId, issueDate, month)
        // The server answered: ok navigates away, but a returned error revalidated nothing, so a refresh owed by an earlier rejected call (the DDO may
        // have been generated) runs here. Awaited inside the transition: `pending` locks the form until it settles.
        const refreshOwed = noteServerReached()
        if ('error' in res) { setError(res.error); toast.error(res.error); if (refreshOwed) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT }); return }
        toast.success('DDO generated')
        router.push(`/dashboard/admin/clients/detachments/${detachmentId}/ddo/print?id=${res.id}`)
      } catch (e) {
        if (isNextRedirect(e)) return // navigating away — no toast
        addBreadcrumbLazy('action.rejected', 'detachments:generate-ddo')
        // The call itself rejected: the DDO may have been generated with only the response lost. Refresh once so the
        // page's DDO list shows it if it was. Awaited inside the transition (`pending` is the lock); the typed dates stay, and an unreachable server says so.
        const msg = actionFailureText(e, maybeDoneText('Generate', 'generated'))
        setError(msg)
        toast.error(msg)
        if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
      } finally {
        setEmptyShellOpen(false)
      }
    })
  }

  function onSubmit(e: React.FormEvent) {
    e.preventDefault()
    // Only an empty detachment asks first; the dialog's Confirm calls generate() itself
    // (the form's native submit is already cancelled above).
    if (guardCount === 0) { setEmptyShellOpen(true); return }
    generate()
  }

  return (
    <>
      <form onSubmit={onSubmit} className="rounded-lg border border-gray-200 bg-white p-4 space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="text-sm">
            <span className="block text-gray-600 mb-1">Issue date</span>
            <input type="date" value={issueDate} onChange={(e) => setIssueDate(e.target.value)}
              className={cn(TAP_MD, 'w-full border border-gray-300 rounded px-2 py-1.5')} required />
          </label>
          <label className="text-sm">
            <span className="block text-gray-600 mb-1">Filing month</span>
            <input type="month" value={month} onChange={(e) => setMonth(e.target.value)}
              className={cn(TAP_MD, 'w-full border border-gray-300 rounded px-2 py-1.5')} required />
          </label>
        </div>
        <p className="text-xs text-gray-500">
          Period: <span className="font-medium text-gray-700">{periodLabel || '—'}</span>
          {' · '}{guardCount} posted guard{guardCount === 1 ? '' : 's'} on this detachment now
        </p>
        {error && <p className="text-sm text-red-600">{error}</p>}
        <button type="submit" disabled={pending}
          className={cn(TAP_MD, 'inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-60')}>
          {pending ? 'Generating…' : 'Generate DDO'}
        </button>
      </form>
      <ConfirmActionDialog
        open={emptyShellOpen}
        onOpenChange={setEmptyShellOpen}
        title="Generate an empty DDO shell?"
        description="This detachment has 0 posted guards."
        confirmLabel="Generate"
        pendingLabel="Generating…"
        pending={pending}
        onConfirm={generate}
      />
    </>
  )
}
