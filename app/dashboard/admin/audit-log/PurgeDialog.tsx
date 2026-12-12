'use client'

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import { purgeAuditLogOlderThan } from './purge-actions'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

export default function PurgeDialog() {
  const safeRefresh = useSafeRefresh()
  const [open, setOpen] = useState(false)
  const [date, setDate] = useState('')
  const [pending, startTransition] = useTransition()
  const [msg, setMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null)
  // The dialog's own open flag + the date it was opened for. The date is kept apart from `confirmOpen`
  // so the title does not blank while the dialog fades out (closing only flips the boolean).
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [confirmDate, setConfirmDate] = useState('')

  function run() {
    setMsg(null)
    if (!date) { setMsg({ tone: 'err', text: 'Pick a cutoff date' }); return }
    setConfirmDate(date)
    setConfirmOpen(true)
  }

  function runPurge() {
    const cutoff = confirmDate
    // purgeAuditLogOlderThan no longer revalidatePath: this handler is the one repaint. The single
    // delete commits or errors, so a returned failure wrote nothing (no repaint); a rejection can
    // follow a committed delete, so it repaints.
    startTransition(async () => {
      let repaint = false
      try {
        const res = await purgeAuditLogOlderThan(cutoff)
        // The action returned (ok or a returned error): the server answered, so a connection-lost toast / armed retry from an earlier rejected
        // purge is stale (h34). `owed`: that rejected purge may have committed and nothing has repainted since.
        const owed = noteServerReached()
        if (!res.ok) {
          setMsg({ tone: 'err', text: res.error })
          toast.error(res.error)
          // A returned error revalidated nothing: run the owed recovery refresh (the return below still reaches the finally).
          if (owed) repaint = true
          return
        }
        setMsg({ tone: 'ok', text: `Deleted ${res.deleted} row${res.deleted === 1 ? '' : 's'}.` })
        if (res.deleted === 0) toast.info(`No rows before ${cutoff}`)
        else toast.success(`Deleted ${res.deleted} row${res.deleted === 1 ? '' : 's'}`)
        repaint = true // the one repaint (below, probed)
      } catch (e) {
        if (isNextRedirect(e)) return // navigation in progress — no toast, nothing to repaint
        addBreadcrumbLazy('action.rejected', 'audit-log:purge')
        const text = actionFailureText(e, 'Purge failed — check your connection and try again. The rows may already be deleted.')
        setMsg({ tone: 'err', text })
        toast.error(text)
        if (!isSignedOutRejection(e)) repaint = true
      } finally {
        setConfirmOpen(false)
        // Inside the transition: the lock must not drop before the (probed) repaint is decided.
        if (repaint) await safeRefresh({ startTransition })
      }
    })
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={cn(TAP_MD, 'text-xs text-red-600 hover:text-red-800 hover:underline')}
      >
        Purge old rows…
      </button>
    )
  }

  return (
    <div className="flex flex-wrap items-end gap-2 border border-red-200 bg-red-50 rounded-md px-3 py-2">
      <label className="flex flex-col gap-1">
        <span className="text-[10px] font-semibold text-red-700 uppercase tracking-wider">Delete rows before</span>
        <input
          type="date"
          value={date}
          onChange={(e) => setDate(e.target.value)}
          className={cn(TAP_MD, 'text-base md:text-sm rounded border-red-300')}
        />
      </label>
      <button
        type="button"
        onClick={run}
        disabled={pending || !date}
        className={cn(TAP_MD, 'px-3 py-1.5 rounded text-xs font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-50')}
      >
        {pending ? 'Deleting…' : 'Delete…'}
      </button>
      <button
        type="button"
        onClick={() => { setOpen(false); setMsg(null); setDate('') }}
        disabled={pending}
        className={cn(TAP_MD, 'px-2 py-1 text-xs text-gray-600 hover:text-gray-900')}
      >
        Cancel
      </button>
      {msg && (
        <span className={`text-xs ${msg.tone === 'ok' ? 'text-green-700' : 'text-red-700'}`}>
          {msg.text}
        </span>
      )}
      <ConfirmActionDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={`Permanently delete all audit log rows before ${confirmDate}?`}
        description="This cannot be undone."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={pending}
        onConfirm={runPurge}
      />
    </div>
  )
}
