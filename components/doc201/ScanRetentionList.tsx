'use client'

// Old scans past the retention period (owner extra f): a checklist with select-all and "Remove selected" behind a ConfirmActionDialog (h34).
// Nothing is deleted unless an admin with 201 edit rights confirms; the result is shown per row and the list repaints once.
import { useState } from 'react'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { PhtDate } from '@/components/datetime/PhtDate'
import { removePastRetentionScans, type RetentionRemoveRow } from '@/lib/doc201/scan-retention-actions'
import { RETENTION_BATCH_MAX } from '@/lib/doc201/scan-retention'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'

export type ScanRetentionRow = {
  historyId: number; guardName: string | null; guardCode: string | null; docLabel: string
  forExpiry: string | null; fileSize: number | null; supersededAt: string
}

function sizeText(n: number | null): string {
  if (n == null) return '—'
  return n >= 1_048_576 ? `${(n / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`
}

export default function ScanRetentionList({ rows, total, years, canRemove }: { rows: ScanRetentionRow[]; total: number; years: number; canRemove: boolean }) {
  const safeRefresh = useSafeRefresh()
  const [picked, setPicked] = useState<Set<number>>(new Set())
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [results, setResults] = useState<Record<number, RetentionRemoveRow>>({})

  const selectable = rows.map((r) => r.historyId)
  const allPicked = selectable.length > 0 && selectable.every((id) => picked.has(id))
  const toggle = (id: number) => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n })
  const toggleAll = () => setPicked(allPicked ? new Set() : new Set(selectable))

  async function run() {
    setBusy(true)
    try {
      const ids = [...picked].slice(0, RETENTION_BATCH_MAX)
      const res = await removePastRetentionScans(ids)
      // The server answered: drop a stale connection-lost toast. A returned error revalidated nothing, so a refresh an earlier rejected call owed runs now (the ok path refreshes below).
      const refreshOwed = noteServerReached()
      if ('error' in res) { toast.error(res.error); if (refreshOwed) await safeRefresh(); return }
      const byId: Record<number, RetentionRemoveRow> = {}
      for (const r of res.data.rows) byId[r.id] = r
      setResults(byId)
      setPicked(new Set(ids.filter((id) => !byId[id]?.ok ? true : false)))
      if (res.data.failed === 0) toast.success(`${res.data.removed} scan${res.data.removed === 1 ? '' : 's'} removed.`)
      else toast.error(`${res.data.removed} removed, ${res.data.failed} could not be removed — see the list.`)
      await safeRefresh() // busy stays set until the probe decides
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'doc201:remove-retention-scans')
      toast.error(actionFailureText(e, maybeDoneText('Remove', 'removed')))
      if (!isSignedOutRejection(e)) await safeRefresh() // busy stays set until the probe decides
    } finally { setBusy(false); setConfirming(false) }
  }

  if (rows.length === 0) {
    return <p className="text-sm text-gray-600">No old scans are past the {years}-year retention period.</p>
  }
  const over = picked.size > RETENTION_BATCH_MAX
  return (
    <div className="space-y-3">
      <p className="text-sm text-gray-700">
        {total} old scan{total === 1 ? '' : 's'} replaced more than {years} years ago. Nothing is removed automatically.
        {canRemove ? ` Remove up to ${RETENTION_BATCH_MAX} at a time.` : ' You have read-only access.'}
      </p>
      {canRemove && (
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={allPicked} onChange={toggleAll} aria-label="Select all" />Select all</label>
          <button type="button" disabled={picked.size === 0 || over || busy} onClick={() => setConfirming(true)}
            className="rounded-md bg-red-600 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50">Remove selected ({picked.size})</button>
          {over && <span className="text-xs text-red-700">Pick at most {RETENTION_BATCH_MAX}.</span>}
        </div>
      )}
      <ul className="divide-y divide-gray-100 rounded-md border border-gray-200 bg-white" aria-label="Scans past retention">
        {rows.map((r) => {
          const res = results[r.historyId]
          return (
            <li key={r.historyId} className="flex flex-wrap items-center gap-3 px-3 py-2 text-sm">
              {canRemove && <input type="checkbox" checked={picked.has(r.historyId)} onChange={() => toggle(r.historyId)} aria-label={`Select ${r.docLabel} of ${r.guardName ?? 'a removed employee'}`} />}
              <span className="font-medium">{r.guardName ?? 'Removed employee'}{r.guardCode ? ` (${r.guardCode})` : ''}</span>
              <span>{r.docLabel}</span>
              <span className="text-gray-600">{r.forExpiry ? <>expiry <PhtDate ymd={r.forExpiry} /></> : 'no expiry'}</span>
              <span className="text-gray-600">replaced <PhtDate instant={r.supersededAt} /></span>
              <span className="text-gray-600">{sizeText(r.fileSize)}</span>
              {res && <span className={res.ok ? 'text-green-700' : 'text-red-700'}>{res.ok ? 'Removed' : res.error}</span>}
            </li>
          )
        })}
      </ul>
      <ConfirmActionDialog
        open={confirming} onOpenChange={(o) => { if (!o) setConfirming(false) }} title={`Remove ${picked.size} old scan${picked.size === 1 ? '' : 's'}?`}
        description={`The files are deleted for good. The history keeps a line saying each was removed under the ${years}-year retention policy.`}
        confirmLabel="Remove" pendingLabel="Removing…" pending={busy}
        onConfirm={() => { void run() }}
      />
    </div>
  )
}
