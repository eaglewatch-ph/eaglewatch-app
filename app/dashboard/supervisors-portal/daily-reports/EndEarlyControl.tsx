'use client'

// Small inline "end early / extend" control for a supervisor's own approved
// augmentation report — calls the same setAugmentationEndDate RPC-backed
// action the admin queue uses
// (app/dashboard/admin/clients/idof/(hub)/augmentation/augmentation-actions.ts),
// so the linked idof_entries ledger row's end_date stays in sync either way.
// Pattern mirrors GenerateDdoForm.tsx (useTransition + positional-arg call,
// `{ ok } | { error }` narrowing) rather than a FormData server-action form.

import { useEffect, useState, useTransition } from 'react'
import { setAugmentationEndDate } from '@/app/dashboard/admin/clients/idof/(hub)/augmentation/augmentation-actions'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

export default function EndEarlyControl({
  reportId,
  reportDate,
  currentEndDate,
}: {
  reportId: string
  reportDate: string
  currentEndDate: string | null
}) {
  const [open, setOpen] = useState(false)
  const [endDate, setEndDate] = useState(currentEndDate ?? reportDate)
  const [error, setError] = useState<string | null>(null)
  const [savedAt, setSavedAt] = useState<number | null>(null)
  const [pending, startTransition] = useTransition()

  // Auto-clear the "✓ Saved" indicator after ~3s so it doesn't persist
  // forever; re-cleaned on unmount or a fresh save (savedAt changing resets
  // the effect, clearing the previous timer first). Mirrors
  // TenantJrfEditControl.tsx (20260925100000 follow-ups).
  useEffect(() => {
    if (!savedAt) return
    const t = setTimeout(() => setSavedAt(null), 3000)
    return () => clearTimeout(t)
  }, [savedAt])

  function cancel() {
    if (pending) return // Cancel is disabled while saving (see the disabled button below)
    setOpen(false)
    setError(null)
    setEndDate(currentEndDate ?? reportDate)
  }

  // Escape to dismiss — same idiom as TenantJrfEditControl.tsx /
  // BacklogTargetControl.tsx; a no-op while a save is in flight.
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') cancel() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, pending])

  function submit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    startTransition(async () => {
      const res = await setAugmentationEndDate(reportId, endDate)
      if ('error' in res) { setError(res.error); return }
      setSavedAt(Date.now())
      setOpen(false)
    })
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={`text-xs font-medium text-blue-600 hover:text-blue-800 hover:underline ${TAP_ALWAYS}`}
      >
        End early / extend
        {savedAt && <span className="ml-1 text-green-600">✓ Saved</span>}
      </button>
    )
  }

  return (
    <form onSubmit={submit} className="flex flex-wrap items-center gap-1.5">
      <input
        type="date"
        value={endDate}
        min={reportDate}
        onChange={(e) => setEndDate(e.target.value)}
        className={`text-xs rounded border-gray-300 py-0.5 ${TAP_ALWAYS}`}
      />
      <button
        type="submit"
        disabled={pending}
        className={`text-xs px-2 py-0.5 rounded text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 ${TAP_ALWAYS}`}
      >
        {pending ? 'Saving…' : 'Save'}
      </button>
      <button
        type="button"
        onClick={cancel}
        disabled={pending}
        className={`text-xs text-gray-500 hover:text-gray-700 disabled:opacity-50 ${TAP_ALWAYS}`}
      >
        Cancel
      </button>
      {error && <span className="w-full text-xs text-red-600">{error}</span>}
    </form>
  )
}
