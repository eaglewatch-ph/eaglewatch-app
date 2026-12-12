'use client'

// Sticky bulk-action bar for the findings worklist (PR-A polish). Simplified
// from compliance/CellBulkBar: status changes need no reason (parity with the
// single-row buttons), so there is no confirm modal — buttons act directly and
// the success toast carries Undo (prior statuses returned by the action).
// Escape clears the selection.

import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { FindingStatus } from '@/lib/post-inspections/load-findings'
import { bulkSetFindingStatus, undoFindingStatus } from './actions'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

export default function FindingsBulkBar({ ids, onClear, onDone }: {
  ids: string[]
  onClear: () => void
  onDone: () => void
}) {
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) onClear() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, onClear])

  // bulk/undoFindingStatus no longer revalidatePath — onDone (the parent's
  // safe refresh) is the ONLY repaint, so it must fire on every exit:
  // success, a returned error, and a rejection mid-loop (the actions are
  // sequential loops of up to 200 updates, so a dropped connection leaves
  // partial writes). finally also releases `busy` so the bar never sticks.
  async function run(status: FindingStatus) {
    if (busy) return
    setBusy(true)
    let signedOut = false
    try {
      const res = await bulkSetFindingStatus({ ids, status })
      if ('error' in res) { toast.error(res.error); return }
      const { undoItems } = res
      toast.success(`Applied ${res.applied}${res.skipped.length ? ` · skipped ${res.skipped.length}` : ''}`, {
        duration: 12000,
        action: undoItems.length > 0 ? {
          label: 'Undo',
          onClick: async () => {
            let signedOut = false
            try {
              const u = await undoFindingStatus({ items: undoItems, from: status })
              if ('error' in u) { toast.error(u.error); return }
              toast.success(`Restored ${u.applied}${u.skipped.length ? ` · skipped ${u.skipped.length}` : ''}`)
            } catch (err) {
              signedOut = isSignedOutRejection(err)
              addBreadcrumbLazy('action.rejected', 'findings-bulk:undo')
              toast.error(actionFailureText(err, 'Undo failed — some findings may not have been restored. Check your connection and try again.'))
            } finally {
              // Signed out: nothing was written, and onDone's re-read would redirect to /login.
              if (!signedOut) onDone()
            }
          },
        } : undefined,
      })
      onClear()
    } catch (err) {
      signedOut = isSignedOutRejection(err)
      addBreadcrumbLazy('action.rejected', 'findings-bulk:status')
      // Selection is kept so the admin can retry the (idempotent) change.
      toast.error(actionFailureText(err, 'Bulk update failed — some findings may have changed. Check your connection and try again.'))
    } finally {
      setBusy(false)
      // Signed out: the selection is kept for a retry and onDone's re-read would redirect to /login.
      if (!signedOut) onDone()
    }
  }

  const btn = cn('rounded border px-2 py-1 text-xs disabled:opacity-50', TAP_MD)
  return (
    <div className="sticky bottom-0 z-10 flex flex-wrap items-center gap-2 rounded-lg border bg-white p-2 text-sm shadow">
      <span className="font-medium">{ids.length} selected</span>
      <button type="button" className={cn(btn, 'hover:bg-blue-50')} disabled={busy} onClick={() => run('reviewed')}>Mark reviewed</button>
      <button type="button" className={cn(btn, 'hover:bg-emerald-50')} disabled={busy} onClick={() => run('resolved')}>Resolve</button>
      <button type="button" className={cn(btn, 'hover:bg-gray-50')} disabled={busy} onClick={() => run('open')}>Reopen</button>
      <button type="button" className={cn('ml-auto', btn, 'hover:bg-gray-50')} disabled={busy} onClick={onClear}>Clear</button>
    </div>
  )
}
