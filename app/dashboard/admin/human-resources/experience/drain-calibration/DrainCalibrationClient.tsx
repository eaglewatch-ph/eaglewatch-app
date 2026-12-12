// app/dashboard/admin/human-resources/experience/drain-calibration/DrainCalibrationClient.tsx
'use client'
import { useState, useTransition } from 'react'
import { useServerDrafts } from '@/lib/ui/use-server-drafts'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { validateDrainOverride } from '@/lib/experience/drain-override'
import type { ResolvedDrainThresholds } from '@/lib/experience/drain'
import type { RecalResult } from '@/lib/experience/recalibrate'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { setDrainOverride, clearDrainOverride } from './actions'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

const SOURCE_META: Record<ResolvedDrainThresholds['source'], { label: string; badge: string }> = {
  manual: { label: 'Manual override', badge: 'bg-purple-100 text-purple-800' },
  auto: { label: 'Auto-calibrated', badge: 'bg-emerald-100 text-emerald-800' },
  default: { label: 'Built-in default', badge: 'bg-gray-100 text-gray-700' },
}

function fmtDatePHT(iso: string): string {
  return new Date(iso).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', year: 'numeric', month: 'short', day: 'numeric' })
}

type Props = {
  resolved: ResolvedDrainThresholds
  preview: RecalResult
  trailing30dNet: number
  minOrganicMonths: number
  /** Human Resources edit right: false hides every override control (the actions refuse viewers). */
  canEdit: boolean
}

// The two override inputs are drafts over the server's thresholds, reconciled per field when a refresh
// brings new ones (useServerDrafts): an input the user has not touched follows the server (override cleared
// here, or set by another admin); an edited one keeps its draft. No remount, so the handler's "may already
// be saved" message and the keyboard focus survive the repaint a rejection triggers.
export function DrainCalibrationClient({
  resolved, preview, trailing30dNet, minOrganicMonths, canEdit,
}: Props) {
  const safeRefresh = useSafeRefresh()
  const { draft, setField } = useServerDrafts({
    warn: String(resolved.override?.warn ?? resolved.thresholds.warn),
    danger: String(resolved.override?.danger ?? resolved.thresholds.danger),
  })
  const warnInput = draft.warn
  const dangerInput = draft.danger
  const setWarnInput = (v: string) => setField('warn', v)
  const setDangerInput = (v: string) => setField('danger', v)
  const [error, setError] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()

  const parsedWarn = Number(warnInput)
  const parsedDanger = Number(dangerInput)
  const clientValidation = validateDrainOverride({ warn: parsedWarn, danger: parsedDanger })

  const sourceMeta = SOURCE_META[resolved.source]
  const netSeverity = trailing30dNet < resolved.thresholds.danger ? 'danger'
    : trailing30dNet < resolved.thresholds.warn ? 'warn' : 'ok'
  const netBadge = netSeverity === 'danger' ? 'text-red-700' : netSeverity === 'warn' ? 'text-amber-700' : 'text-emerald-700'

  function handleSave() {
    setError(null)
    if (!clientValidation.ok) { setError(clientValidation.error); return }
    // setDrainOverride no longer revalidatePath: this handler is the one repaint. A returned
    // failure follows a failed single statement (nothing written, no repaint); a rejection can
    // follow a committed write, so it repaints.
    startTransition(async () => {
      let repaint = false
      try {
        const res = await setDrainOverride({ warn: parsedWarn, danger: parsedDanger })
        // The server answered: drop a stale connection-lost toast. A returned error revalidated nothing, so a refresh an earlier rejected save owed runs now.
        const owed = noteServerReached()
        if (!res.ok) { setError(res.error); if (owed) repaint = true; return }
        // Awaited inside the transition that locks the form: it stays locked until the refreshed override lands.
        await safeRefresh({ startTransition })
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'drain-calibration:save')
        setError(actionFailureText(e, 'Save failed — check your connection and try again. The override may already be saved.'))
        if (!isSignedOutRejection(e)) repaint = true
      } finally {
        // Inside the transition that locks the form; the drafts on screen are unsaved edits.
        if (repaint) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT, startTransition })
      }
    })
  }

  function handleClear() {
    setError(null)
    startTransition(async () => {
      let repaint = false
      try {
        const res = await clearDrainOverride()
        const owed = noteServerReached()
        if (!res.ok) { setError(res.error); if (owed) repaint = true; return }
        await safeRefresh({ startTransition })
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'drain-calibration:clear')
        setError(actionFailureText(e, 'Clear failed — check your connection and try again. The override may already be cleared.'))
        if (!isSignedOutRejection(e)) repaint = true
      } finally {
        // Inside the transition that locks the form; the drafts on screen are unsaved edits.
        if (repaint) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT, startTransition })
      }
    })
  }

  function handleApplyRecommendation() {
    if (!preview.updated) return
    setWarnInput(String(preview.warn))
    setDangerInput(String(preview.danger))
  }

  return (
    <div className="space-y-4">
      {/* Effective thresholds */}
      <div className="rounded-lg border bg-white p-4">
        <div className="mb-3 flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-gray-800">Effective thresholds</h2>
          <span className={cn('inline-flex h-6 items-center rounded-full px-2 text-xs font-semibold', sourceMeta.badge)}>
            {sourceMeta.label}
          </span>
        </div>
        <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
          <div>
            <dt className="text-xs text-gray-500">Warn</dt>
            <dd className="text-lg font-semibold tabular-nums text-amber-700">{resolved.thresholds.warn} yrs/30d</dd>
          </div>
          <div>
            <dt className="text-xs text-gray-500">Danger</dt>
            <dd className="text-lg font-semibold tabular-nums text-red-700">{resolved.thresholds.danger} yrs/30d</dd>
          </div>
          <div>
            <dt className="text-xs text-gray-500">Trailing 30-day net</dt>
            <dd className={cn('text-lg font-semibold tabular-nums', netBadge)}>{trailing30dNet.toFixed(0)} yrs</dd>
          </div>
          <div>
            <dt className="text-xs text-gray-500">Auto-calibration last ran</dt>
            <dd className="text-sm text-gray-700">{resolved.calibratedAt ? fmtDatePHT(resolved.calibratedAt) : 'Never'}</dd>
          </div>
        </dl>
        {resolved.source === 'manual' && resolved.override?.setAt && (
          <p className="mt-3 text-xs text-gray-500">
            Manual override set {fmtDatePHT(resolved.override.setAt)} — this wins over auto-calibration until cleared below.
          </p>
        )}
      </div>

      {/* Data availability + computed recommendation */}
      <div className="rounded-lg border bg-white p-4">
        <h2 className="mb-3 text-sm font-semibold text-gray-800">Auto-calibration</h2>
        {preview.updated ? (
          <div className="space-y-2">
            <p className="text-sm text-gray-700">
              Computed recommendation from {preview.basis.months.length} complete organic months:{' '}
              <span className="font-semibold tabular-nums text-amber-700">warn {preview.warn}</span>{' · '}
              <span className="font-semibold tabular-nums text-red-700">danger {preview.danger}</span> yrs/30d
              {' '}(worst month {preview.basis.worstMonth.month}, net {preview.basis.worstMonth.net.toFixed(0)} yrs).
            </p>
            {(preview.warn !== resolved.thresholds.warn || preview.danger !== resolved.thresholds.danger) ? (
              <div className="flex flex-wrap items-center gap-2 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800">
                <span>Differs from the effective thresholds above.</span>
                {canEdit && (
                  <button type="button" onClick={handleApplyRecommendation}
                    className={cn('rounded-md border border-amber-300 bg-white px-2 py-1 text-xs font-semibold text-amber-800 hover:bg-amber-100', TAP_MD)}>
                    Use these values below
                  </button>
                )}
              </div>
            ) : (
              <p className="text-sm text-emerald-700">Matches the effective thresholds — nothing to change.</p>
            )}
          </div>
        ) : (
          <div className="rounded-md bg-gray-50 px-3 py-2 text-sm text-gray-600">
            <p className="font-medium text-gray-700">Not enough data to auto-calibrate yet.</p>
            {preview.reason === 'insufficient-organic-months' ? (
              <p className="mt-1">
                {preview.monthsAvailable} of {minOrganicMonths} required complete organic months are available
                (need {minOrganicMonths - preview.monthsAvailable} more) — the {' '}
                <code className="rounded bg-gray-200 px-1">-120 / -240</code> built-in defaults remain in force
                until roughly the required span has passed.
              </p>
            ) : (
              <p className="mt-1">
                {preview.monthsAvailable} complete organic months are available, but none showed a net organic
                loss — there is nothing to calibrate a drain alert against yet.
              </p>
            )}
          </div>
        )}
      </div>

      {/* Manual override form */}
      <div className="rounded-lg border bg-white p-4">
        <h2 className="mb-1 text-sm font-semibold text-gray-800">Manual override</h2>
        <p className="mb-3 text-xs text-gray-500">
          Set the alert thresholds directly. Both values must be negative, and danger must be more negative than
          warn — otherwise the danger alert would never fire.
        </p>
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1">
            <label htmlFor="drain-warn" className="text-xs font-medium text-gray-500">Warn (net-yrs/30d)</label>
            <input id="drain-warn" type="number" step="1" value={warnInput} readOnly={!canEdit}
              onChange={e => setWarnInput(e.target.value)}
              className={cn('w-32 rounded-md border px-2 py-1.5 text-base md:text-sm tabular-nums', TAP_MD)} />
          </div>
          <div className="space-y-1">
            <label htmlFor="drain-danger" className="text-xs font-medium text-gray-500">Danger (net-yrs/30d)</label>
            <input id="drain-danger" type="number" step="1" value={dangerInput} readOnly={!canEdit}
              onChange={e => setDangerInput(e.target.value)}
              className={cn('w-32 rounded-md border px-2 py-1.5 text-base md:text-sm tabular-nums', TAP_MD)} />
          </div>
          {canEdit && (
            <button type="button" disabled={isPending} onClick={handleSave}
              className={cn('rounded-md bg-gray-900 px-3 py-1.5 text-sm font-semibold text-white hover:bg-gray-800 disabled:opacity-50', TAP_MD)}>
              Save override
            </button>
          )}
          {canEdit && resolved.source === 'manual' && (
            <button type="button" disabled={isPending} onClick={handleClear}
              className={cn('rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50', TAP_MD)}>
              Clear override
            </button>
          )}
        </div>
        {!clientValidation.ok && (warnInput !== '' || dangerInput !== '') && (
          <p className="mt-2 text-sm text-amber-600">{clientValidation.error}</p>
        )}
        {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
      </div>
    </div>
  )
}
