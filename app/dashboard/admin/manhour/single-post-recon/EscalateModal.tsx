// app/dashboard/admin/manhour/single-post-recon/EscalateModal.tsx
'use client'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useFocusTrap } from '@/lib/use-focus-trap'
import { FLAG_LABELS } from '@/lib/manhour/single-post-recon'
import {
  prefillIASFromSinglePost,
  ESCALATE_DEVIATION_LABELS,
  type EscalatableGroup,
} from '@/lib/manhour/single-post-recon-escalate'
import { escalateSinglePostFlag, escalateSinglePostBulk, type EscalateInput } from './escalate-actions'
import { cn } from '@/lib/utils'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { TAP_MD } from '@/lib/ui/tap-target'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

type Props = {
  groups: EscalatableGroup[]   // 1 = single mode; >1 = bulk mode
  periodAnchor: string         // the period 'from' date
  onClose: () => void
}

export function EscalateModal({ groups, periodAnchor, onClose }: Props) {
  const safeRefresh = useSafeRefresh()
  const single = groups.length === 1
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Per-group selected dates (default: all checked), keyed by `${guard_id}|${flag_code}`.
  const [selected, setSelected] = useState<Record<string, Set<string>>>(() => {
    const init: Record<string, Set<string>> = {}
    for (const g of groups) init[`${g.guard_id}|${g.flag_code}`] = new Set(g.dates.map((d) => d.work_date))
    return init
  })
  // Single-mode editable narrative.
  const initialNarrative = useMemo(() => {
    if (!single) return ''
    const g = groups[0]
    return prefillIASFromSinglePost({ group: g, workDates: g.dates.map((d) => d.work_date) }).incident_what ?? ''
  }, [single, groups])
  const [narrative, setNarrative] = useState(initialNarrative)
  // Always mounted while open — the parent unmounts on close, so pass `true`.
  const dialogRef = useRef<HTMLDivElement>(null)
  useFocusTrap(true, dialogRef)

  // Escape-to-close + body-scroll lock, matching the app's modal convention
  // (FileForGuardModal / RecordArrivalModal). Don't close mid-submit.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => { if (e.key === 'Escape' && !submitting) onClose() }
    document.addEventListener('keydown', handler)
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', handler)
      document.body.style.overflow = prevOverflow
    }
  }, [submitting, onClose])

  function toggleDate(key: string, date: string) {
    setSelected((prev) => {
      const next = new Set(prev[key])
      if (next.has(date)) next.delete(date)
      else next.add(date)
      return { ...prev, [key]: next }
    })
  }

  async function onFile() {
    setSubmitting(true)
    setError(null)
    const inputs: EscalateInput[] = groups
      .map((g) => {
        const key = `${g.guard_id}|${g.flag_code}`
        const dates = [...(selected[key] ?? new Set<string>())].sort()
        return {
          detachment_id: g.detachment_id,
          guard_id: g.guard_id,
          flag_code: g.flag_code,
          period_anchor: periodAnchor,
          work_dates: dates,
          narrativeOverride: single ? narrative : undefined,
        }
      })
      .filter((i) => i.work_dates.length > 0)

    if (inputs.length === 0) {
      setError('Select at least one date.')
      setSubmitting(false)
      return
    }

    try {
      if (single) {
        const r = await escalateSinglePostFlag(inputs[0])
        // The server answered. A returned error repaints nothing, so run a refresh an earlier rejected call left owed (ok refreshes below).
        const refreshOwed = noteServerReached()
        if (!r.ok) {
          setError(r.error); setSubmitting(false)
          if (refreshOwed) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
          return
        }
      } else {
        const { results } = await escalateSinglePostBulk(inputs)
        const refreshOwed = noteServerReached()
        const failed = results.filter((r) => !r.ok)
        if (failed.length === results.length) {
          setError(failed[0]?.error ?? 'All cases failed.'); setSubmitting(false)
          if (refreshOwed) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
          return
        }
        if (failed.length > 0) {
          // Partial success: refresh so the filed ones drop out underneath, but keep the
          // modal open and surface how many still need attention (rather than closing silently).
          void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
          setError(`Filed ${results.length - failed.length} of ${results.length}. ${failed.length} could not be filed: ${failed[0]?.error ?? 'unknown error'}`)
          setSubmitting(false)
          return
        }
      }
      void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
      onClose()
    } catch (e) {
      if (isNextRedirect(e)) return // navigating away — no error text
      addBreadcrumbLazy('action.rejected', 'single-post-recon:escalate')
      // The call itself rejected (network drop, deploy): the case(s) may already be filed. Re-read once so the list
      // behind this modal shows the truth; the modal stays open, and a retry is safe (the server dedups by natural key).
      setError(actionFailureText(e, maybeDoneText('File', 'filed')))
      setSubmitting(false)
      if (!isSignedOutRejection(e)) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
    }
  }

  return (
    // tap-ok: full-screen modal backdrop (`fixed inset-0 … bg-black/50`) whose only handler is click-outside-to-close — already far larger than 44px in both axes, the constant would do nothing
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={() => { if (!submitting) onClose() }}>
      <div
        ref={dialogRef}
        className="max-h-[88dvh] w-full max-w-lg overflow-y-auto rounded-xl bg-white p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        <h2 className="text-base font-semibold text-gray-900">
          {single ? 'File disciplinary case' : `File ${groups.length} cases`}
        </h2>
        <p className="mt-0.5 text-xs text-gray-500">
          A blotter number is allocated only when you confirm. Review the dates first.
        </p>

        <div className="mt-4 space-y-4">
          {groups.map((g) => {
            const key = `${g.guard_id}|${g.flag_code}`
            return (
              <div key={key} className="rounded-lg border border-gray-200 p-3">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium text-gray-900">{g.guard_name ?? g.guard_id}</span>
                  <span className="rounded-full bg-rose-100 px-2 py-0.5 text-[11px] text-rose-800 ring-1 ring-rose-200">
                    {FLAG_LABELS[g.flag_code]}
                  </span>
                </div>
                <p className="mt-1 text-[11px] text-gray-500">{ESCALATE_DEVIATION_LABELS[g.flag_code]}</p>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {g.dates.map((d) => {
                    const on = selected[key]?.has(d.work_date)
                    return (
                      <button
                        key={d.work_date}
                        type="button"
                        onClick={() => toggleDate(key, d.work_date)}
                        className={cn(
                          `rounded-full px-2 py-0.5 text-[11px] ring-1 transition ${
                            on ? 'bg-indigo-600 text-white ring-indigo-600' : 'bg-white text-gray-500 ring-gray-300'
                          }`,
                          TAP_MD,
                        )}
                      >
                        {d.work_date}{d.shift ? ` · ${d.shift}` : ''}
                      </button>
                    )
                  })}
                </div>
              </div>
            )
          })}

          {single && (
            <div>
              <label className="text-xs font-medium text-gray-700">Narrative (incident description)</label>
              <textarea
                value={narrative}
                onChange={(e) => setNarrative(e.target.value)}
                rows={4}
                className={cn('mt-1 w-full rounded-lg border border-gray-300 p-2 text-base md:text-sm focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500', TAP_MD)}
              />
            </div>
          )}
        </div>

        {error && <p className="mt-3 text-xs text-rose-600">{error}</p>}

        <div className="mt-5 flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={submitting}
            className={cn('rounded-lg px-3 py-1.5 text-sm text-gray-600 hover:bg-gray-100 disabled:opacity-50', TAP_MD)}>
            Cancel
          </button>
          <button type="button" onClick={onFile} disabled={submitting}
            className={cn('rounded-lg bg-rose-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-rose-700 disabled:opacity-50', TAP_MD)}>
            {submitting ? 'Filing…' : single ? 'File case' : `File ${groups.length} cases`}
          </button>
        </div>
      </div>
    </div>
  )
}
