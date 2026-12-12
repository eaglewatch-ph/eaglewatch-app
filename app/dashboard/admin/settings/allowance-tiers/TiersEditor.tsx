// app/dashboard/admin/settings/allowance-tiers/TiersEditor.tsx
'use client'

import { useState, useTransition } from 'react'
import { saveTierVersion } from './actions'
import type { TierRow } from '@/lib/allowance/types'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

interface Props {
  current: TierRow[]
  currentVersion: number | null
  canEdit?: boolean
  /** Server-computed PHT calendar date (todayPHT()) — seeds the new-version
   *  date input. Reading Date.now() here during render could disagree
   *  between the SSR pass and the device clock and fail hydration (#418). */
  today: string
}

interface EditableRow { threshold: string; amount: string; per_guard_addl: string }

function toEditable(r: TierRow): EditableRow {
  return { threshold: String(r.threshold), amount: String(r.amount), per_guard_addl: String(r.per_guard_addl) }
}

export default function TiersEditor({ current, currentVersion, canEdit = true, today }: Props) {
  const [rows, setRows] = useState<EditableRow[]>(current.length ? current.map(toEditable) : [{ threshold: '', amount: '', per_guard_addl: '100' }])
  // The version the draft rows were based on, pinned with them: a refresh brings a newer `currentVersion` prop but leaves the draft
  // as it was, and the save's version check must compare against the version the draft started from, not the live prop.
  const [draftVersion, setDraftVersion] = useState<number | null>(currentVersion)
  const [effectiveFrom, setEffectiveFrom] = useState<string>(today)
  const [error, setError] = useState<string | null>(null)
  const [savedMsg, setSavedMsg] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()
  const safeRefresh = useSafeRefresh()

  const updateRow = (i: number, k: keyof EditableRow, v: string) => {
    setRows((rs) => rs.map((r, j) => (j === i ? { ...r, [k]: v } : r)))
  }
  const addRow = () => setRows((rs) => [...rs, { threshold: '', amount: '', per_guard_addl: '100' }])
  const removeRow = (i: number) => setRows((rs) => rs.filter((_, j) => j !== i))

  const handleSave = () => {
    setError(null); setSavedMsg(null)
    // A blank box must not become 0 (Number('') === 0): refuse it, and negative, repeated or backdated values, before calling the action.
    const fields = rows.flatMap((r) => [r.threshold, r.amount, r.per_guard_addl])
    if (fields.some((v) => v.trim() === '' || !Number.isFinite(Number(v)))) {
      setError('Fill in every guard count, amount and per-guard amount with a number.'); return
    }
    const parsed = rows.map((r) => ({
      threshold: Number(r.threshold),
      amount: Number(r.amount),
      per_guard_addl: Number(r.per_guard_addl),
    }))
    if (parsed.some((p) => p.threshold < 0 || p.amount < 0 || p.per_guard_addl < 0)) {
      setError('Guard counts and amounts cannot be negative.'); return
    }
    if (parsed.some((p) => !Number.isInteger(p.threshold))) {
      setError('Guard counts must be whole numbers.'); return
    }
    if (new Set(parsed.map((p) => p.threshold)).size !== parsed.length) {
      setError('Two tiers have the same guard count.'); return
    }
    if (!effectiveFrom) { setError('Choose the date the new tiers start.'); return }
    const currentStart = current[0]?.effective_from
    if (currentStart && effectiveFrom < currentStart) {
      setError('The start date cannot be before the date the current tiers start.'); return
    }
    // saveTierVersion no longer revalidatePath: this handler is the one repaint. The save is one database
    // transaction, but a rejection (the answer lost on the way back) can follow a
    // committed write: repaint on those paths too, or the page shows a stale current version (a returned error repaints probed, in the finally; a
    // REJECTION repaints probed, h34, with the unsaved-edits wording).
    startTransition(async () => {
      let repaint = false
      try {
        const result = await saveTierVersion({ effectiveFrom, expectedVersion: draftVersion, rows: parsed })
        noteServerReached() // the server answered: drop a stale connection toast; every path below repaints (an owed refresh included)
        if ('error' in result) { setError(result.error); repaint = true; return }
        setSavedMsg(`Saved as version ${result.data.version}.`)
        // This editor's own save: the draft now IS that version, so the next save builds on it. The rows already hold
        // the saved values; they are not rewritten, so an edit typed while the save was in flight survives.
        setDraftVersion(result.data.version)
        await safeRefresh({ startTransition }) // awaited: the form stays locked until the refreshed page lands
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'allowance-tiers:save-tiers')
        setError(actionFailureText(e, 'Save failed — check your connection and try again. The new tier version may already be saved.'))
        // Awaited inside the transition: the form stays locked until the refresh is decided.
        if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
      } finally {
        // a returned error (the action answered): the form still holds the user's edits, so a failed probe says "your changes are still here"
        if (repaint) await safeRefresh({ startTransition, message: UNSAVED_EDITS_TOAST_TEXT })
      }
    })
  }

  return (
    <section className="bg-white border border-gray-200 rounded-xl overflow-hidden mb-6">
      <header className="px-4 py-3 bg-gray-50 border-b border-gray-200 flex items-center justify-between">
        <div>
          <h2 className="text-sm font-semibold text-gray-800">
            {currentVersion === null ? 'No active tier version yet — create v1' : `Current version: v${currentVersion}`}
          </h2>
          <p className="text-xs text-gray-500 mt-0.5">Edit thresholds and amounts. Saving creates a new version with the chosen effective-from date.</p>
        </div>
      </header>

      <div className="p-4">
        {!canEdit && (
          <div className="mb-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
            Read-only — only the SuperAdmin can edit the tier schedule.
          </div>
        )}
        <fieldset disabled={!canEdit} className="contents">
        <label className="text-xs font-semibold text-gray-700 block mb-1">Effective from</label>
        <input type="date" value={effectiveFrom} onChange={(e) => setEffectiveFrom(e.target.value)}
          className={cn(TAP_MD, 'text-base md:text-sm border border-gray-300 rounded px-2 py-1 mb-4')} />

        <table className="w-full text-sm">
          <thead className="bg-gray-50 text-xs uppercase text-gray-500">
            <tr><th className="text-left px-3 py-2">Guards ≥</th><th className="text-right px-3 py-2">Amount</th><th className="text-right px-3 py-2">Per-guard add&apos;l</th><th className="w-10"></th></tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {rows.map((r, i) => (
              <tr key={i}>
                <td className="px-3 py-2"><input value={r.threshold} onChange={(e) => updateRow(i, 'threshold', e.target.value)} className={cn(TAP_MD, 'w-24 border rounded px-2 py-1 text-right')} /></td>
                <td className="px-3 py-2"><input value={r.amount} onChange={(e) => updateRow(i, 'amount', e.target.value)} className={cn(TAP_MD, 'w-32 border rounded px-2 py-1 text-right')} /></td>
                <td className="px-3 py-2"><input value={r.per_guard_addl} onChange={(e) => updateRow(i, 'per_guard_addl', e.target.value)} className={cn(TAP_MD, 'w-24 border rounded px-2 py-1 text-right')} /></td>
                <td className="px-3 py-2"><button onClick={() => removeRow(i)} className={cn(TAP_ICON_MD, 'text-gray-400 hover:text-red-600')}>×</button></td>
              </tr>
            ))}
          </tbody>
        </table>

        <button onClick={addRow} className={cn(TAP_MD, 'text-sm text-blue-600 hover:text-blue-700 mt-2')}>+ Add tier</button>

        {error && <div className="mt-3 text-sm text-red-700 bg-red-50 border border-red-200 rounded px-3 py-2">{error}</div>}
        {savedMsg && <div className="mt-3 text-sm text-green-700 bg-green-50 border border-green-200 rounded px-3 py-2">{savedMsg}</div>}

        <div className="mt-4 flex justify-end gap-2">
          <button onClick={handleSave} disabled={isPending} className={cn(TAP_MD, 'px-3 py-1.5 text-sm font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50')}>
            {isPending ? 'Saving…' : 'Save as new version'}
          </button>
        </div>
        </fieldset>
      </div>
    </section>
  )
}
