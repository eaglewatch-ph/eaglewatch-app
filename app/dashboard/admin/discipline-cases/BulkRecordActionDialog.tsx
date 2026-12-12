'use client'

// Bulk "Record the same action" dialog for the Discipline Cases workbench. Reuses
// the exact field logic of RecordActionForm (action select + conditional
// suspension days + RTB date) and applies it to many eligible IAS cases at once
// via bulkRecordActionTaken, then shows an {applied, skipped} summary.

import { useEffect, useState, useTransition } from 'react'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { bulkRecordActionTaken } from './actions'
import { ACTION_VALUES } from './lib/validate-action'
import { ACTION_LABELS } from './CaseBadges'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const SUSPENSION_KINDS = new Set(['suspension', 'defer_suspension', 'stagger_suspension'])

export function BulkRecordActionDialog({ iasIds, onClose, onApplied }: {
  /** Eligible IAS ids (unactioned, non-voided). */
  iasIds: string[]
  onClose: () => void
  /** Called after a successful apply so the caller can clear the selection. */
  onApplied: () => void
}) {
  const safeRefresh = useSafeRefresh()
  const [action, setAction] = useState('')
  const [days, setDays] = useState('')
  const [rtb, setRtb] = useState('')
  const [summary, setSummary] = useState<{ applied: number; skipped: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pending, start] = useTransition()
  const needsDays = SUSPENSION_KINDS.has(action)

  // Escape-to-dismiss (matches the drawer Sheet's affordance).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  function submit() {
    setError(null)
    start(async () => {
      const res = await bulkRecordActionTaken({
        iasIds, actionTaken: action,
        suspensionDays: needsDays ? Number(days) || null : null,
        rtbDate: needsDays && rtb ? rtb : null,
      })
      // The action revalidates nothing: the ok path refreshes below; a returned error only when an earlier rejected call owes one.
      const refreshOwed = noteServerReached()
      if (!res.ok) { setError(res.error); if (refreshOwed) await safeRefresh({ startTransition: start }); return }
      setSummary({ applied: res.applied, skipped: res.skipped.length })
      onApplied() // before the probe: the summary (Done / Escape / backdrop) is already live, so a late call could clear a newer selection
      await safeRefresh({ startTransition: start }) // the Apply button stays busy until the refreshed rows land
    })
  }

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="Record the same action">
      {/* tap-ok: full-screen backdrop — the dialog card is the real target */}
      <div className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div className="relative w-full max-w-sm rounded-xl border border-gray-200 bg-white p-4 shadow-xl">
        {summary ? (
          <div className="space-y-3">
            <h3 className="text-sm font-semibold text-gray-900">Done</h3>
            <p className="text-sm text-gray-700">
              Recorded on <span className="font-medium">{summary.applied}</span> case{summary.applied === 1 ? '' : 's'}.
              {summary.skipped > 0 && (
                <> <span className="text-gray-500">Skipped {summary.skipped} (already actioned / voided).</span></>
              )}
            </p>
            <button onClick={onClose} className={cn(TAP_MD, 'w-full rounded-md bg-gray-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-gray-800')}>Done</button>
          </div>
        ) : (
          <div className="space-y-3">
            <div>
              <h3 className="text-sm font-semibold text-gray-900">Record the same action</h3>
              <p className="mt-0.5 text-xs text-gray-500">
                Applies to {iasIds.length} eligible case{iasIds.length === 1 ? '' : 's'}. Already-actioned or voided cases are skipped.
              </p>
            </div>
            <select value={action} onChange={(e) => setAction(e.target.value)} className={cn(TAP_SELECT_MD, 'w-full rounded-md border px-2 py-1.5 text-base md:text-sm')} aria-label="Action">
              <option value="">Select action…</option>
              {ACTION_VALUES.map((vv) => <option key={vv} value={vv}>{ACTION_LABELS[vv]}</option>)}
            </select>
            {needsDays && (
              <div className="flex gap-2">
                <input type="number" min={1} value={days} onChange={(e) => setDays(e.target.value)} placeholder="Days" className={cn(TAP_MD, 'w-24 rounded-md border px-2 py-1.5 text-base md:text-sm')} aria-label="Suspension days" />
                <input type="date" value={rtb} onChange={(e) => setRtb(e.target.value)} className={cn(TAP_MD, 'flex-1 rounded-md border px-2 py-1.5 text-base md:text-sm')} aria-label="Return to duty date" />
              </div>
            )}
            {error && <p className="text-xs text-rose-600">{error}</p>}
            <div className="flex gap-2">
              <button onClick={onClose} className={cn(TAP_MD, 'flex-1 rounded-md border px-3 py-1.5 text-sm text-gray-600 hover:bg-gray-50')}>Cancel</button>
              <button onClick={submit} disabled={pending || !action || iasIds.length === 0}
                className={cn(TAP_MD, 'flex-1 rounded-md bg-rose-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-rose-700 disabled:opacity-50')}>
                {pending ? 'Recording…' : `Apply to ${iasIds.length}`}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
