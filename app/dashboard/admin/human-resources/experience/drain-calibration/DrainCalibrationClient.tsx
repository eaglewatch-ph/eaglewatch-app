// app/dashboard/admin/human-resources/experience/drain-calibration/DrainCalibrationClient.tsx
'use client'
import { useState, useTransition } from 'react'
import { useServerDrafts } from '@/lib/ui/use-server-drafts'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Panel } from '@/components/ui/panel'
import { StatusChip, type StatusTone } from '@/components/ui/status-chip'
import { PhtDate } from '@/components/datetime/PhtDate'
import { TAP_MD } from '@/lib/ui/tap-target'
import { validateDrainOverride } from '@/lib/experience/drain-override'
import type { ResolvedDrainThresholds } from '@/lib/experience/drain'
import type { RecalResult } from '@/lib/experience/recalibrate'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { setDrainOverride, clearDrainOverride } from './actions'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

const SOURCE_META: Record<ResolvedDrainThresholds['source'], { label: string; tone: StatusTone }> = {
  manual: { label: 'Manual override', tone: 'info' },
  auto: { label: 'Auto-calibrated', tone: 'success' },
  default: { label: 'Built-in default', tone: 'neutral' },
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
  const netBadge = netSeverity === 'danger' ? 'text-danger-fg' : netSeverity === 'warn' ? 'text-warning-fg' : 'text-success-fg'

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
      <Panel title="Current alert levels" actions={<StatusChip tone={sourceMeta.tone}>{sourceMeta.label}</StatusChip>}>
        <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
          <div>
            <dt className="text-xs text-muted-foreground">Warning level</dt>
            <dd className="text-lg font-semibold tabular-nums text-warning-fg">{resolved.thresholds.warn} years</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Serious level</dt>
            <dd className="text-lg font-semibold tabular-nums text-danger-fg">{resolved.thresholds.danger} years</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Last 30 days, net</dt>
            <dd className={cn('text-lg font-semibold tabular-nums', netBadge)}>{trailing30dNet.toFixed(0)} years</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">Auto-calibration last ran</dt>
            <dd className="text-sm">{resolved.calibratedAt ? <PhtDate instant={resolved.calibratedAt} /> : 'Never'}</dd>
          </div>
        </dl>
        <p className="mt-3 text-xs text-muted-foreground">
          Each level is the years of experience lost in 30 days (a negative number) at which the alert turns on.
        </p>
        {resolved.source === 'manual' && resolved.override?.setAt && (
          <p className="mt-2 text-xs text-muted-foreground">
            Manual override set <PhtDate instant={resolved.override.setAt} />. It wins over auto-calibration until you clear it below.
          </p>
        )}
      </Panel>

      {/* Data availability + computed recommendation */}
      <Panel title="Auto-calibration">
        {preview.updated ? (
          <div className="space-y-2">
            <p className="text-sm">
              Suggested from {preview.basis.months.length} complete months without bulk imports:{' '}
              <span className="font-semibold tabular-nums text-warning-fg">warning {preview.warn}</span>{' · '}
              <span className="font-semibold tabular-nums text-danger-fg">serious {preview.danger}</span> years lost in 30 days
              {' '}(worst month {preview.basis.worstMonth.month}, net {preview.basis.worstMonth.net.toFixed(0)} years).
            </p>
            {(preview.warn !== resolved.thresholds.warn || preview.danger !== resolved.thresholds.danger) ? (
              <div className="flex flex-wrap items-center gap-2 rounded-md bg-warning-bg px-3 py-2 text-sm text-warning-fg">
                <span>Differs from the current levels above.</span>
                {canEdit && (
                  <Button type="button" variant="outline" onClick={handleApplyRecommendation} className={TAP_MD}>
                    Use these values
                  </Button>
                )}
              </div>
            ) : (
              <p className="text-sm text-success-fg">Matches the current levels. Nothing to change.</p>
            )}
          </div>
        ) : (
          <div className="rounded-md bg-muted px-3 py-2 text-sm text-muted-foreground">
            <p className="font-medium text-foreground">Not enough data to auto-calibrate yet.</p>
            {preview.reason === 'insufficient-organic-months' ? (
              <p className="mt-1">
                {preview.monthsAvailable} of the {minOrganicMonths} complete months without bulk imports that are needed
                (need {minOrganicMonths - preview.monthsAvailable} more). The built-in levels of -120 and -240 stay in force
                until enough months have passed.
              </p>
            ) : (
              <p className="mt-1">
                {preview.monthsAvailable} complete months without bulk imports are available, but none lost experience overall,
                so there is nothing to set an alert level against yet.
              </p>
            )}
          </div>
        )}
      </Panel>

      {/* Manual override form */}
      <Panel title="Manual override">
        <p className="mb-3 text-xs text-muted-foreground">
          Set the alert levels yourself. Both must be negative, and the serious level must be lower than the warning level,
          otherwise the warning alert would never turn on.
        </p>
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1">
            <label htmlFor="drain-warn" className="text-xs font-medium text-muted-foreground">Warning level (years lost in 30 days)</label>
            <Input id="drain-warn" type="number" step="1" value={warnInput} readOnly={!canEdit}
              onChange={e => setWarnInput(e.target.value)}
              className={cn('w-40 tabular-nums', TAP_MD)} />
          </div>
          <div className="space-y-1">
            <label htmlFor="drain-danger" className="text-xs font-medium text-muted-foreground">Serious level (years lost in 30 days)</label>
            <Input id="drain-danger" type="number" step="1" value={dangerInput} readOnly={!canEdit}
              onChange={e => setDangerInput(e.target.value)}
              className={cn('w-40 tabular-nums', TAP_MD)} />
          </div>
          {canEdit && (
            <Button type="button" disabled={isPending} onClick={handleSave} className={TAP_MD}>
              Save override
            </Button>
          )}
          {canEdit && resolved.source === 'manual' && (
            <Button type="button" variant="outline" disabled={isPending} onClick={handleClear} className={TAP_MD}>
              Clear override
            </Button>
          )}
        </div>
        {!clientValidation.ok && (warnInput !== '' || dangerInput !== '') && (
          <p className="mt-2 text-sm text-warning-fg">{clientValidation.error}</p>
        )}
        {error && <p role="alert" className="mt-2 text-sm text-danger-fg">{error}</p>}
      </Panel>
    </div>
  )
}
