'use client'

// Small inline admin editor for a report's tenant / JRF-signed-date
// (20260925100000). Pattern mirrors EndEarlyControl.tsx (useTransition +
// positional-arg action call, `{ ok } | { error }` narrowing) one directory
// over in supervisors-portal/daily-reports, plus Escape-to-cancel matching
// BacklogTargetControl.tsx's popover idiom — available at ANY report status
// (decision 2: the JRF often arrives after the guard is already deployed),
// so this renders unconditionally in AugmentationExpandedPanel, not gated by
// row.state like the approve/reject/closeout controls beside it.

import { useEffect, useState, useTransition } from 'react'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { setAugmentationTenantJrf } from './augmentation-actions'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

export default function TenantJrfEditControl({
  reportId,
  currentTenantName,
  currentJrfSignedOn,
}: {
  reportId: string
  currentTenantName: string | null
  currentJrfSignedOn: string | null
}) {
  const safeRefresh = useSafeRefresh()
  const [open, setOpen] = useState(false)
  const [tenantName, setTenantName] = useState(currentTenantName ?? '')
  const [jrfSignedOn, setJrfSignedOn] = useState(currentJrfSignedOn ?? '')
  const [error, setError] = useState<string | null>(null)
  const [savedAt, setSavedAt] = useState<number | null>(null)
  // What this instance last saved, plus the props it saw at the time. The
  // queue mounts a table AND a card panel for the same report (one hidden by
  // CSS), so input state seeded once at mount goes stale the moment the OTHER
  // instance saves — and a stale blank field would then overwrite the saved
  // value. Every open therefore re-seeds from the latest props, except in the
  // window between this instance's own save and the refresh delivering
  // the new props, when its own saved values are the newer truth.
  const [lastSave, setLastSave] = useState<{
    tenantName: string | null
    jrfSignedOn: string | null
    basisTenant: string | null
    basisJrf: string | null
  } | null>(null)
  const [pending, startTransition] = useTransition()

  // The override lives only until refreshed props arrive: once they change,
  // they acknowledge (or supersede, via the other instance) this save, and
  // keeping it would resurrect a value that was cleared afterwards — e.g.
  // blank → "BDO" here → cleared in the card view → props back to blank,
  // which would otherwise look like "props unchanged since my save".
  useEffect(() => {
    setLastSave(null)
  }, [currentTenantName, currentJrfSignedOn])

  function latestValues(): { tenantName: string; jrfSignedOn: string } {
    const propsUnchangedSinceSave = lastSave
      && lastSave.basisTenant === currentTenantName
      && lastSave.basisJrf === currentJrfSignedOn
    if (lastSave && propsUnchangedSinceSave) {
      return { tenantName: lastSave.tenantName ?? '', jrfSignedOn: lastSave.jrfSignedOn ?? '' }
    }
    return { tenantName: currentTenantName ?? '', jrfSignedOn: currentJrfSignedOn ?? '' }
  }

  function openEditor() {
    const v = latestValues()
    setTenantName(v.tenantName)
    setJrfSignedOn(v.jrfSignedOn)
    setError(null)
    setOpen(true)
  }

  function cancel() {
    if (pending) return // Cancel is disabled while saving (see the disabled button below)
    setOpen(false)
    setError(null)
  }

  // Escape to dismiss — matches BacklogTargetControl.tsx's popover idiom.
  // No-op while a save is in flight (mirrors the disabled Cancel button) —
  // dismissing mid-save would abandon the pending request's UI state while
  // the write itself keeps going.
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') cancel() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, pending])

  // Auto-clear the "✓ Saved" indicator after ~3s so it doesn't persist
  // forever; re-cleaned on unmount or a fresh save (savedAt changing resets
  // the effect, clearing the previous timer first).
  useEffect(() => {
    if (!savedAt) return
    const t = setTimeout(() => setSavedAt(null), 3000)
    return () => clearTimeout(t)
  }, [savedAt])

  function submit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    startTransition(async () => {
      const res = await setAugmentationTenantJrf(reportId, tenantName, jrfSignedOn)
      if ('error' in res) { setError(res.error); return }
      // Reset local input state to the saved (normalised) values, matching
      // the siblings in AugmentationExpandedPanel.tsx (~43, 62) — otherwise
      // e.g. a whitespace-only tenant save (normalised to NULL by the RPC)
      // leaves the input still showing the raw spaces the user typed.
      setTenantName(res.tenantName ?? '')
      setJrfSignedOn(res.jrfSignedOn ?? '')
      setLastSave({
        tenantName: res.tenantName ?? null,
        jrfSignedOn: res.jrfSignedOn ?? null,
        basisTenant: currentTenantName,
        basisJrf: currentJrfSignedOn,
      })
      setSavedAt(Date.now())
      setOpen(false)
      await safeRefresh({ startTransition })
    })
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={openEditor}
        className={`text-xs font-medium text-blue-600 hover:text-blue-800 hover:underline ${TAP_ALWAYS}`}
      >
        Edit tenant / JRF
        {savedAt && <span className="ml-1 text-green-600">✓ Saved</span>}
      </button>
    )
  }

  return (
    <form onSubmit={submit} className="space-y-2">
      <label className="block text-xs">
        <span className="text-gray-500">Tenant</span>
        <input
          type="text"
          value={tenantName}
          maxLength={120}
          placeholder="e.g. BDO"
          onChange={(e) => setTenantName(e.target.value)}
          className={`mt-0.5 block w-full text-xs rounded border-gray-300 py-1 ${TAP_ALWAYS}`}
        />
      </label>
      <label className="block text-xs">
        <span className="text-gray-500">JRF signed date</span>
        <input
          type="date"
          value={jrfSignedOn}
          onChange={(e) => setJrfSignedOn(e.target.value)}
          className={`mt-0.5 block w-full text-xs rounded border-gray-300 py-1 ${TAP_ALWAYS}`}
        />
      </label>
      <div className="flex items-center gap-1.5">
        <button
          type="submit"
          disabled={pending}
          className={`text-xs px-2 py-1 rounded text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 ${TAP_ALWAYS}`}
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
      </div>
      {error && <p className="text-xs text-red-600">{error}</p>}
    </form>
  )
}
