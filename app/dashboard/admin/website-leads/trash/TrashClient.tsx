'use client'

// Trash list + row actions. Restore is one click (it's reversible — you can
// just delete again); purge takes a second confirming click, because it is the
// only action in this feature that actually loses data.

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import { restoreLead, purgeLead } from '../actions'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

export type TrashRow = {
  id: string
  kind: 'inquiry' | 'application'
  label: string | null
  status: string | null
  leadCreatedAt: string | null
  deletedAt: string
  deletedByName: string | null
}

export default function TrashClient({
  rows,
  canManage,
  truncated,
}: {
  rows: TrashRow[]
  canManage: boolean
  truncated: boolean
}) {
  const safeRefresh = useSafeRefresh()
  // The row's buttons stay locked for the whole action AND the refresh that follows it: `pending` spans the awaited safe refresh because that
  // refresh runs inside this transition (the `startTransition` option), so a restored / purged row cannot be clicked again while it is still listed.
  const [pending, startTransition] = useTransition()
  const [busyId, setBusyId] = useState<string | null>(null)
  const [confirmingId, setConfirmingId] = useState<string | null>(null)

  function onRestore(row: TrashRow) {
    setBusyId(row.id)
    startTransition(async () => {
      let r: Awaited<ReturnType<typeof restoreLead>>
      try {
        r = await restoreLead(row.id)
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'website-leads-trash:restore')
        // The call rejected (network drop, deploy): the restore may have landed with only the response lost, so repaint once, still locked (the refresh runs inside the transition).
        toast.error(actionFailureText(e, maybeDoneText('Restore', 'restored')))
        if (!isSignedOutRejection(e)) await safeRefresh({ startTransition })
        return
      }
      // The server answered; the action revalidates nothing, so a refresh an earlier rejected call left owed runs after a returned error.
      const refreshOwed = noteServerReached()
      if (r.ok) {
        toast.success(`Restored ${row.label ?? 'lead'}`)
        await safeRefresh({ startTransition })
      } else {
        toast.error(r.error)
        if (refreshOwed) await safeRefresh({ startTransition })
      }
    })
  }

  function onPurge(row: TrashRow) {
    setBusyId(row.id)
    startTransition(async () => {
      let r: Awaited<ReturnType<typeof purgeLead>>
      try {
        r = await purgeLead(row.id)
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'website-leads-trash:purge')
        setConfirmingId(null)
        toast.error(actionFailureText(e, maybeDoneText('Delete', 'deleted')))
        if (!isSignedOutRejection(e)) await safeRefresh({ startTransition })
        return
      }
      const refreshOwed = noteServerReached()
      setConfirmingId(null)
      if (r.ok) {
        toast.success(`Permanently deleted ${row.label ?? 'lead'}`)
        await safeRefresh({ startTransition })
      } else {
        toast.error(r.error)
        if (refreshOwed) await safeRefresh({ startTransition })
      }
    })
  }

  if (rows.length === 0) {
    return (
      <div className="rounded-lg border border-gray-200 bg-white px-4 py-10 text-center">
        <p className="text-sm font-medium text-gray-900">Trash is empty</p>
        <p className="mt-1 text-sm text-gray-500">Deleted leads will appear here.</p>
      </div>
    )
  }

  return (
    <div className="space-y-2">
      {truncated && (
        <p className="text-xs text-gray-500">
          Showing the {rows.length} most recently deleted leads.
        </p>
      )}

      <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
        <table className="w-full min-w-[720px] text-sm">
          <thead className="border-b border-gray-200 bg-gray-50">
            <tr className="text-left text-xs uppercase tracking-wide text-gray-500">
              <th scope="col" className="px-3 py-2 font-medium">Lead</th>
              <th scope="col" className="px-3 py-2 font-medium">Type</th>
              <th scope="col" className="px-3 py-2 font-medium">Status when deleted</th>
              <th scope="col" className="px-3 py-2 font-medium">Deleted</th>
              {canManage && <th scope="col" className="px-3 py-2 text-right font-medium">Actions</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {rows.map((row) => {
              const busy = pending && busyId === row.id
              const confirming = confirmingId === row.id
              return (
                <tr key={row.id} className="align-top">
                  <td className="px-3 py-2">
                    <p className="font-medium text-gray-900">{row.label || '—'}</p>
                    {row.leadCreatedAt && (
                      <p className="text-xs text-gray-500">Received <PhtDateTime value={row.leadCreatedAt} preset="medium" /></p>
                    )}
                  </td>
                  <td className="px-3 py-2 text-gray-700">
                    {row.kind === 'application' ? 'Application' : 'Inquiry'}
                  </td>
                  <td className="px-3 py-2">
                    <span className="inline-flex items-center rounded bg-gray-100 px-1.5 py-0.5 text-xs font-medium capitalize text-gray-700">
                      {row.status ?? 'unknown'}
                    </span>
                  </td>
                  <td className="px-3 py-2">
                    <p className="text-xs text-gray-700"><PhtDateTime value={row.deletedAt} preset="medium" /></p>
                    {row.deletedByName && (
                      <p className="text-xs text-gray-500">by {row.deletedByName}</p>
                    )}
                  </td>
                  {canManage && (
                    <td className="px-3 py-2">
                      <div className="flex flex-wrap items-center justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => onRestore(row)}
                          disabled={busy}
                          className={cn(TAP_MD, 'rounded-md border border-blue-200 bg-blue-50 px-2 py-1 text-xs font-medium text-blue-700 hover:bg-blue-100 disabled:opacity-60 disabled:cursor-not-allowed')}
                        >
                          {busy ? 'Working…' : 'Restore'}
                        </button>
                        {confirming ? (
                          <>
                            <button
                              type="button"
                              onClick={() => onPurge(row)}
                              disabled={busy}
                              className={cn(TAP_MD, 'rounded-md bg-red-600 px-2 py-1 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-60 disabled:cursor-not-allowed')}
                            >
                              {busy ? 'Deleting…' : 'Permanently delete'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmingId(null)}
                              disabled={busy}
                              className={cn(TAP_MD, 'text-xs font-medium text-gray-600 hover:underline disabled:opacity-60')}
                            >
                              Cancel
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmingId(row.id)}
                            disabled={busy}
                            className={cn(TAP_MD, 'rounded-md border border-gray-300 bg-white px-2 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-60 disabled:cursor-not-allowed')}
                          >
                            Delete forever
                          </button>
                        )}
                      </div>
                    </td>
                  )}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      {!canManage && (
        <p className="text-xs text-gray-500">
          Only Super Admins and Department Managers can restore or permanently delete.
        </p>
      )}
    </div>
  )
}
