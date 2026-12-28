'use client'

// "Previous scans (n)" of one document (plan R7-1): version / expiry, uploaded on / by, replaced on / by, reason, View (a signed URL through the
// gated getScanHistoryUrl), and -- admins with 201 edit only -- "Remove" (purgeScanHistory behind a ConfirmActionDialog). A purged row
// reads "Removed <date>"; a file that is gone reads "File no longer available". The guard sees the same list view-only.

import { useState } from 'react'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { PhtDate } from '@/components/datetime/PhtDate'
import { getScanHistoryUrl, purgeScanHistory } from '@/lib/doc201/copy-actions'
import { scanReasonText, type ScanHistoryEntry } from '@/lib/doc201/copy-view'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, failedText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { openPendingTab } from '@/lib/ui/new-tab-fallback'

/** Newest replacement first; the id (a monotonic sequence) breaks a tie so the order never depends on the order the caller grouped the rows in. */
export function newestFirst(entries: ScanHistoryEntry[]): ScanHistoryEntry[] {
  return [...entries].sort((a, b) => (Date.parse(b.supersededAt) - Date.parse(a.supersededAt)) || (b.id - a.id))
}

export default function ScanHistoryPanel({ entries, canPurge, defaultOpen = false }: { entries: ScanHistoryEntry[]; canPurge: boolean; defaultOpen?: boolean }) {
  const safeRefresh = useSafeRefresh()
  const [busyId, setBusyId] = useState<number | null>(null)
  const [removing, setRemoving] = useState<ScanHistoryEntry | null>(null)
  if (entries.length === 0) return null

  async function view(e: ScanHistoryEntry) {
    setBusyId(e.id)
    const tab = openPendingTab() // inside the click, before the signing call (a late window.open is dropped by the pop-up blocker)
    try {
      const res = await getScanHistoryUrl(e.id)
      // The server answered: drop a stale connection-lost toast; a read revalidates nothing, so a refresh an earlier rejected remove owed runs now.
      if (noteServerReached()) void safeRefresh()
      if ('error' in res) { toast.error(res.error); return }
      tab.show(res.data.url, 'Could not open the file.', 'file')
    } catch (err) {
      addBreadcrumbLazy('action.rejected', 'doc201:scan-history-url')
      toast.error(actionFailureText(err, failedText('Open the file')))
    } finally { tab.cancel(); setBusyId(null) }
  }

  async function remove(e: ScanHistoryEntry) {
    setBusyId(e.id)
    try {
      const res = await purgeScanHistory(e.id)
      noteServerReached() // both branches below refresh
      if ('error' in res) { toast.error(res.error); await safeRefresh(); return }   // busyId stays set until the probe decides
      toast.success('Scan removed.')
      setRemoving(null)
      await safeRefresh()   // purgeScanHistory revalidates nothing: one repaint (busyId stays set until the probe decides)
    } catch (err) {
      addBreadcrumbLazy('action.rejected', 'doc201:purge-scan')
      toast.error(actionFailureText(err, maybeDoneText('Remove', 'removed')))
      if (!isSignedOutRejection(err)) await safeRefresh() // busyId stays set until the probe decides
    } finally { setBusyId(null) }
  }

  return (
    <details className="mt-1 text-xs" open={defaultOpen || undefined}>
      <summary className="cursor-pointer text-gray-600 hover:underline">Previous scans ({entries.length})</summary>
      <ul className="mt-1 divide-y divide-gray-100 rounded-md border border-gray-200 bg-white" aria-label="Previous scans">
        {newestFirst(entries).map((e) => (
          <li key={e.id} className="flex flex-wrap items-center justify-between gap-2 px-2 py-1.5">
            <span className="text-gray-700">
              {e.forExpiry ? <>Expiry <PhtDate ymd={e.forExpiry} /></> : 'No expiry'}
              {e.uploadedAt && <> · uploaded <PhtDate instant={e.uploadedAt} />{e.uploadedByName ? ` by ${e.uploadedByName}` : ''}</>}
              {' '}· replaced <PhtDate instant={e.supersededAt} />{e.supersededByName ? ` by ${e.supersededByName}` : ''}
              {' '}· {scanReasonText(e.reason)}
            </span>
            <span className="flex items-center gap-2">
              {e.purgedAt ? (
                <span className="text-gray-500">Removed <PhtDate instant={e.purgedAt} /></span>
              ) : e.purgePending ? (
                <span className="text-gray-500">Removal in progress</span>
              ) : (
                <>
                  <button type="button" disabled={busyId === e.id} onClick={() => void view(e)} className="font-medium text-blue-700 hover:underline disabled:opacity-50">View</button>
                  {canPurge && (
                    <button type="button" disabled={busyId === e.id} onClick={() => setRemoving(e)} className="font-medium text-red-600 hover:underline disabled:opacity-50">Remove</button>
                  )}
                </>
              )}
            </span>
          </li>
        ))}
      </ul>
      <ConfirmActionDialog
        open={!!removing} onOpenChange={(o) => { if (!o) setRemoving(null) }} title="Remove this old scan?"
        description="The file is deleted for good (privacy / wrong file). The history keeps a line saying it was removed."
        confirmLabel="Remove" pendingLabel="Removing…" pending={busyId !== null && !!removing && busyId === removing.id}
        onConfirm={() => { if (removing) void remove(removing) }}
      />
    </details>
  )
}
