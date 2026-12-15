'use client'

import { useState } from 'react'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { deleteQuickRepeats } from './actions'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { actionFailureText } from '@/lib/ui/failure-text'

/** One-click cleanup for pairs sent again within a minute
 *  (lib/soundoff/quick-repeats.ts). `deleteIds` is the plan the page rendered;
 *  the action re-checks it against fresh data before deleting. */
export default function QuickRepeatsBar({ pairCount, deleteIds }: { pairCount: number; deleteIds: string[] }) {
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ tone: 'ok' | 'warn' | 'error'; text: string } | null>(null)
  // The ids the dialog counts, captured at click time: the action deletes exactly these, even if the
  // page re-renders with a different plan while the dialog is open. Kept in its own state while a
  // separate boolean drives `open`, so the count does not blank while the dialog animates closed.
  const [confirmIds, setConfirmIds] = useState<string[] | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const safeRefresh = useSafeRefresh()

  if (deleteIds.length === 0 && !msg) return null

  function ask() {
    setConfirmIds(deleteIds)
    setConfirmOpen(true)
  }

  async function run() {
    const ids = confirmIds
    if (!ids) return
    setBusy(true)
    setMsg(null)
    try {
      const res = await deleteQuickRepeats({ deleteIds: ids })
      if (!res.ok) {
        setMsg({ tone: 'error', text: res.error })
        toast.error(res.error)
      } else {
        setMsg({
          // green only when every repeat was moved; amber when nothing or only part was
          tone: res.deleted === 0 || res.skipped > 0 ? 'warn' : 'ok',
          text: `Moved ${res.deleted} to Trash.` + (res.skipped ? ` ${res.skipped} skipped — they changed since this page loaded, sit in a submitted payroll period, or are on your own record.` : ''),
        })
        // Re-read the page and the layout: the repeats leave the list and the
        // sidebar duplicates badge drops now (see DuplicatePairCard). This bar
        // is not keyed, so the message above survives the refresh.
        await safeRefresh() // awaited: the button stays locked until the refresh is decided
      }
    } catch (e) {
      if (isNextRedirect(e)) return
      const text = actionFailureText(e, 'Could not reach the server — refresh and try again.')
      setMsg({ tone: 'error', text })
      toast.error(text)
    } finally {
      setBusy(false)
      setConfirmOpen(false)
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm">
      {deleteIds.length > 0 && (
        <>
          <span className="text-blue-900">
            {pairCount} pair{pairCount === 1 ? ' is' : 's are'} the same sound-off sent again within a minute.
          </span>
          <button
            type="button"
            onClick={ask}
            disabled={busy}
            className={cn(TAP_MD, 'ml-auto rounded-md bg-blue-600 px-3 py-1.5 font-medium text-white hover:bg-blue-700 disabled:opacity-50')}
          >
            {busy ? 'Deleting…' : `Delete the ${deleteIds.length} repeat${deleteIds.length === 1 ? '' : 's'}`}
          </button>
        </>
      )}
      {msg && (
        <span role="status" className={msg.tone === 'ok' ? 'text-green-700' : msg.tone === 'warn' ? 'text-amber-700' : 'text-red-700'}>
          {msg.text}
        </span>
      )}
      <ConfirmActionDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={`Move ${confirmIds?.length ?? 0} repeat sound-off${confirmIds?.length === 1 ? '' : 's'} to Trash?`}
        description="For each pair sent within a minute, the copy with a photo (then GPS, then the earliest) is kept. Deleted copies can be restored from Trash."
        confirmLabel="Move to Trash"
        pendingLabel="Moving…"
        pending={busy}
        onConfirm={run}
      />
    </div>
  )
}
