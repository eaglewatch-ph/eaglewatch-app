'use client'
import { useState } from 'react'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { discardImport, getImportFileUrl, revertImport } from './actions'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { PhtDate } from '@/components/datetime/PhtDate'
import type { ImportHistoryRow } from '@/lib/mcdo-stores/import/history'
import { downloadSignedUrl } from '@/lib/ui/new-tab-fallback'

const STATUS_STYLES: Record<string, string> = {
  committed: 'bg-green-100 text-green-700 border-green-200',
  preview: 'bg-amber-100 text-amber-700 border-amber-200',
  reverted: 'bg-orange-100 text-orange-700 border-orange-200',
  superseded: 'bg-blue-100 text-blue-700 border-blue-200',
  discarded: 'bg-gray-100 text-gray-500 border-gray-200',
}

// A half-applied import a later one folded in is not a separate import: its changes are undone with that one.
function statusLabel(r: ImportHistoryRow): string {
  if (r.stoppedHalfway) return 'Stopped half-way'
  if (r.status !== 'superseded') return r.status
  return r.foldedIntoQuarter ? `Half-applied, folded into ${r.foldedIntoQuarter} import` : 'Half-applied, folded into a later import'
}

export default function HistoryPanel({ rows, canEdit = false }: {
  rows: ImportHistoryRow[]
  /** Classification write axis for 'reports-sa', computed server-side in
   *  page.tsx and threaded down — never re-derived here. Defaults to false
   *  so an unthreaded caller fails closed. */
  canEdit?: boolean
}) {
  const safeRefresh = useSafeRefresh()
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const [revertingId, setRevertingId] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [discardId, setDiscardId] = useState<string | null>(null)
  const [discarding, setDiscarding] = useState(false)

  async function openFile(id: string) {
    setBusyId(id); setError(null)
    try {
      const res = await getImportFileUrl(id)
      setBusyId(null)
      // The saved source is a spreadsheet the browser downloads, not shows: download in this page (a pending tab would stay open and empty beside it).
      if ('error' in res) setError(res.error)
      else downloadSignedUrl(res.url, 'Could not open the file. Try again.')
    } finally {
      setBusyId(null)
    }
  }

  async function doRevert(id: string) {
    setRevertingId(id); setError(null); setNotice(null)
    let res: Awaited<ReturnType<typeof revertImport>>
    try {
      res = await revertImport(id)
    } catch (e) {
      // The call rejected (network drop, deploy, timeout), so some of the undo may have landed: one refresh shows the truth. The busy state is always cleared.
      setRevertingId(null); setConfirmId(null)
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', 'mcdo-import-history:revert')
      setError(actionFailureText(e, maybeDoneText('Undo', 'undone')))
      if (!isSignedOutRejection(e)) await safeRefresh()
      return
    }
    setRevertingId(null); setConfirmId(null)
    if ('error' in res) setError(res.error)
    else {
      // Undo restores a detachment's store code only while its store is still linked to it.
      const skipped = res.counts.detachmentsSkipped
      if (skipped > 0) setNotice(`Import undone. ${skipped} linked detachment${skipped === 1 ? ' was' : 's were'} left as they are because the store link changed since the import.`)
      void safeRefresh()
    }
  }

  // Discard ends an import the old app stopped half-way so it stops blocking new imports; the store changes it already made stay as they are.
  async function doDiscard(id: string) {
    setDiscarding(true); setError(null); setNotice(null)
    let res: Awaited<ReturnType<typeof discardImport>>
    try {
      res = await discardImport(id)
    } catch (e) {
      // The call rejected, so the discard may have landed: one refresh shows the truth. The busy state is always cleared.
      setDiscarding(false); setDiscardId(null)
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', 'mcdo-import-history:discard')
      setError(actionFailureText(e, maybeDoneText('Discard', 'discarded')))
      if (!isSignedOutRejection(e)) await safeRefresh()
      return
    }
    setDiscarding(false); setDiscardId(null)
    if ('error' in res) setError(res.error)
    else void safeRefresh()
  }

  if (rows.length === 0) return null

  return (
    <div className="border-t border-gray-200 p-4 md:p-6">
      <details>
        <summary className="cursor-pointer text-sm font-medium text-gray-900 select-none">Recent imports ({rows.length})</summary>
        {error && <p className="mt-2 rounded-md bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700">{error}</p>}
        {notice && <p className="mt-2 rounded-md bg-amber-50 border border-amber-200 px-3 py-2 text-sm text-amber-800">{notice}</p>}
        <div className="mt-3 overflow-x-auto rounded-lg border border-gray-200">
          <table className="min-w-full text-sm">
            <thead className="bg-gray-50 text-left text-xs font-medium uppercase text-gray-500">
              <tr>
                <th className="px-3 py-2">Quarter</th>
                <th className="px-3 py-2">Imported by</th>
                <th className="px-3 py-2">Date</th>
                <th className="px-3 py-2">File saved</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2 text-right">New</th>
                <th className="px-3 py-2 text-right">Changed</th>
                <th className="px-3 py-2 text-right">Closed</th>
                <th className="px-3 py-2 text-right">Reopened</th>
                <th className="px-3 py-2">Source file</th>
                <th className="px-3 py-2">Undo</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {rows.map((r) => (
                <tr key={r.id}>
                  <td className="px-3 py-2 font-medium text-gray-900">{r.sourceQuarter}</td>
                  <td className="px-3 py-2 text-gray-700">{r.importedByName}</td>
                  <td className="px-3 py-2 text-gray-600"><PhtDate instant={r.committedAt ?? r.createdAt} /></td>
                  <td className="px-3 py-2 text-gray-600">{r.fileSavedAt ? <PhtDate instant={r.fileSavedAt} /> : <span className="text-gray-300">—</span>}</td>
                  <td className="px-3 py-2">
                    <span className={`rounded-full border px-2 py-0.5 text-xs font-medium ${STATUS_STYLES[r.status] ?? STATUS_STYLES.discarded}`}>{statusLabel(r)}</span>
                  </td>
                  <td className="px-3 py-2 text-right text-gray-700">{r.counts.new}</td>
                  <td className="px-3 py-2 text-right text-gray-700">{r.counts.changed}
                    {r.counts.recoded > 0 && <span className="block text-xs text-gray-400">{r.counts.recoded} recoded</span>}
                  </td>
                  <td className="px-3 py-2 text-right text-gray-700">{r.counts.closed}</td>
                  <td className="px-3 py-2 text-right text-gray-700">{r.counts.reopened}</td>
                  <td className="px-3 py-2">
                    {r.hasFile ? (
                      <button type="button" disabled={busyId === r.id} onClick={() => openFile(r.id)} className="text-blue-700 hover:underline disabled:opacity-50">
                        {busyId === r.id ? 'Opening…' : 'Download'}
                      </button>
                    ) : <span className="text-gray-300">—</span>}
                  </td>
                  <td className="px-3 py-2">
                    {r.revertable && canEdit ? (
                      confirmId === r.id ? (
                        <span className="flex items-center gap-2 whitespace-nowrap">
                          <span className="text-xs text-gray-600">Undo {r.counts.new} new / {r.counts.changed} changed{r.counts.recoded > 0 ? ` (${r.counts.recoded} recoded)` : ''} / {r.counts.closed} closed / {r.counts.reopened} reopened?</span>
                          <button type="button" disabled={revertingId === r.id} onClick={() => doRevert(r.id)} className="rounded-md bg-red-600 px-2 py-1 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50">
                            {revertingId === r.id ? 'Undoing…' : 'Confirm'}
                          </button>
                          <button type="button" disabled={revertingId === r.id} onClick={() => setConfirmId(null)} className="text-xs text-gray-500 hover:underline disabled:opacity-50">Cancel</button>
                        </span>
                      ) : (
                        <button type="button" onClick={() => { setConfirmId(r.id); setError(null) }} className="text-red-700 hover:underline">Undo this import</button>
                      )
                    ) : r.stoppedHalfway && canEdit ? (
                      <button type="button" onClick={() => { setDiscardId(r.id); setError(null) }} className="text-red-700 hover:underline">Discard</button>
                    ) : <span className="text-gray-300">—</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
      <ConfirmActionDialog
        open={discardId !== null}
        onOpenChange={(o) => { if (!o && !discarding) setDiscardId(null) }}
        title="Discard this stopped import?"
        description="Store changes it already made stay as they are; it only stops blocking new imports."
        confirmLabel="Discard"
        pendingLabel="Discarding…"
        pending={discarding}
        onConfirm={() => { if (discardId) void doDiscard(discardId) }}
      />
    </div>
  )
}
