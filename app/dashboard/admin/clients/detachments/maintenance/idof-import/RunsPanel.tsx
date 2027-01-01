'use client'

import { useState, useTransition } from 'react'
import type { ImportRunRow } from '@/lib/idof-import/runs-history'
import { revertIdofImport } from './actions'
import { cn } from '@/lib/utils'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { TAP_MD } from '@/lib/ui/tap-target'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

const STATUS_STYLES: Record<string, string> = {
  committed: 'bg-green-100 text-green-800',
  previewed: 'bg-amber-100 text-amber-800',
  reverted: 'bg-orange-100 text-orange-800',
  failed: 'bg-red-100 text-red-800',
}

export default function RunsPanel({ runs }: { runs: ImportRunRow[] }) {
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Runs whose revert changed rows but could not finish or be marked reverted: Undo stays hidden for
  // the rest of the page session so it cannot be run a second time.
  const [incomplete, setIncomplete] = useState<Set<string>>(() => new Set())
  const [pending, startTransition] = useTransition()
  const safeRefresh = useSafeRefresh()

  function onRevert(id: string) {
    setError(null)
    // revertIdofImport no longer revalidatePath: this handler is the one repaint. The revert
    // deletes in chunks and un-enriches row by row, so a returned { error } (or a rejection)
    // can follow earlier work that already landed: repaint on those paths too. The confirm
    // stays open so the user can retry the still-revertible run. Every repaint goes through the reachability
    // probe (a bare refresh that fails hard-reloads the page and drops the message).
    startTransition(async () => {
      let repaint = false
      let rejected = false
      try {
        const res = await revertIdofImport(id)
        // The server answered: every returned result repaints below, so a refresh owed by an earlier
        // rejected undo is covered; this only drops the connection-lost toast.
        noteServerReached()
        if ('error' in res) {
          setError(res.error)
          if (res.statusUpdateFailed) {
            setIncomplete((prev) => new Set(prev).add(id))
            setConfirmId(null)
          }
          repaint = true
          return
        }
        setConfirmId(null)
        repaint = true
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'idof-import:revert')
        setError(actionFailureText(e, 'Undo failed — check your connection and try again. Some rows may already be undone.'))
        rejected = !isSignedOutRejection(e)
      } finally {
        // Awaited inside the transition so the Undo lock holds until the refresh is decided.
        if (repaint || rejected) await safeRefresh()
      }
    })
  }

  return (
    <details className="rounded-lg border bg-white" open={runs.length > 0}>
      <summary className="cursor-pointer select-none px-4 py-2 text-sm font-medium">Import runs ({runs.length})</summary>
      <div className="overflow-x-auto px-4 pb-3">
        {error && <p className="mb-2 text-sm text-red-600">{error}</p>}
        {runs.length === 0 ? (
          <p className="text-sm text-gray-500">No runs yet.</p>
        ) : (
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b text-gray-500">
                {['When', 'By', 'File', 'Status', 'Created', 'Enriched', 'Skipped', 'Undo'].map((h) => (
                  <th key={h} className="py-1.5 pr-3 font-medium">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.id} className="border-b border-gray-100 align-top">
                  <td className="py-1.5 pr-3"><PhtDateTime value={new Date(r.createdAt)} preset="numeric" /></td>
                  <td className="py-1.5 pr-3">{r.createdByName}</td>
                  <td className="py-1.5 pr-3">{r.fileName ?? '—'}</td>
                  <td className="py-1.5 pr-3">
                    <span className={`rounded-full px-2 py-0.5 ${STATUS_STYLES[r.status] ?? 'bg-gray-100'}`}>{r.status}</span>
                    {r.errorText && <div className="mt-0.5 max-w-56 truncate text-red-600" title={r.errorText}>{r.errorText}</div>}
                  </td>
                  <td className="py-1.5 pr-3">{r.counts.created ?? '—'}</td>
                  <td className="py-1.5 pr-3">{r.counts.enrichedApplied ?? '—'}</td>
                  <td className="py-1.5 pr-3">{r.counts.skipped ?? '—'}</td>
                  <td className="py-1.5 pr-3">
                    {incomplete.has(r.id) && <span className="text-gray-500">Revert incomplete. Do not undo again.</span>}
                    {r.revertable && !incomplete.has(r.id) && confirmId !== r.id && (
                      <button type="button" onClick={() => setConfirmId(r.id)} className={cn(TAP_MD, 'rounded border px-2 py-0.5')}>
                        Undo…
                      </button>
                    )}
                    {confirmId === r.id && !incomplete.has(r.id) && (
                      <span className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          disabled={pending}
                          onClick={() => onRevert(r.id)}
                          className={cn(TAP_MD, 'rounded bg-red-600 px-2 py-0.5 font-medium text-white disabled:opacity-50')}
                        >
                          {pending ? 'Undoing…' : `Undo ${r.counts.created ?? 0} creates + ${r.counts.enrichedApplied ?? 0} enrichments`}
                        </button>
                        <button type="button" onClick={() => setConfirmId(null)} className={cn(TAP_MD, 'rounded border px-2 py-0.5')}>Cancel</button>
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </details>
  )
}
