// app/dashboard/admin/settings/SaPayrollSettingsForm.tsx
'use client'

import { useActionState, useEffect } from 'react'
import { toast } from 'sonner'
import { saveSaPayrollSettings } from './actions'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const LABEL = 'block text-sm font-medium text-gray-700 mb-1'
const INPUT = cn('w-full max-w-[140px] border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500', TAP_MD)

export default function SaPayrollSettingsForm({
  initialRegularDutyHours,
  initialPointEventCreditMins,
  initialIdleMinGapMins,
  initialOpenDutyNudgeHours,
  initialIdleAnomalyPct,
  initialPeriodCloseGraceDays,
  canEdit = true,
}: {
  initialRegularDutyHours: string
  initialPointEventCreditMins: string
  initialIdleMinGapMins: string
  initialOpenDutyNudgeHours: string
  initialIdleAnomalyPct: string
  initialPeriodCloseGraceDays: string
  canEdit?: boolean
}) {
  const [state, formAction, isPending] = useActionState(saveSaPayrollSettings, {})

  useEffect(() => {
    if (state?.success) toast.success('SA payroll settings saved.')
    if (state?.error) toast.error(state.error)
  }, [state])

  return (
    <form action={formAction} className="space-y-6">
      <fieldset disabled={!canEdit} className="contents space-y-6">
        <section className="rounded-lg border border-gray-200 bg-white p-5 space-y-4">
          <div>
            <h2 className="text-sm font-semibold text-gray-800 mb-0.5">Duty Ledger</h2>
            <p className="text-xs text-gray-500">
              Controls the SA payroll computation: worked hours come from Start → End sound-off
              durations; day-offs count 0 hours; idle time is insight-only and never reduces pay.
            </p>
          </div>

          <div>
            <label htmlFor="sa_payroll_regular_duty_hours" className={LABEL}>Regular duty length (hours)</label>
            <input
              id="sa_payroll_regular_duty_hours"
              type="number"
              name="sa_payroll_regular_duty_hours"
              min={1}
              max={24}
              step={1}
              defaultValue={initialRegularDutyHours}
              className={INPUT}
            />
            <p className="mt-1 text-xs text-gray-400">
              Duty time beyond this counts as overtime, per duty. Default: 12.
            </p>
          </div>

          <div>
            <label htmlFor="sa_payroll_point_event_credit_mins" className={LABEL}>Timestamp-only event credit (minutes)</label>
            <input
              id="sa_payroll_point_event_credit_mins"
              type="number"
              name="sa_payroll_point_event_credit_mins"
              min={0}
              max={240}
              step={5}
              defaultValue={initialPointEventCreditMins}
              className={INPUT}
            />
            <p className="mt-1 text-xs text-gray-400">
              Active-time credit for events that only record a moment (detachment inspections,
              critical incidents). Affects the idle insight only — never paid hours. Default: 60.
            </p>
          </div>

          <div>
            <label htmlFor="sa_payroll_idle_min_gap_mins" className={LABEL}>Minimum idle gap (minutes, 0 = off)</label>
            <input
              id="sa_payroll_idle_min_gap_mins"
              type="number"
              name="sa_payroll_idle_min_gap_mins"
              min={0}
              max={240}
              step={5}
              defaultValue={initialIdleMinGapMins}
              className={INPUT}
            />
            <p className="mt-1 text-xs text-gray-400">
              When set, only uncovered stretches at least this long count as idle — small
              between-task gaps are ignored. Default: 0 (every gap counts).
            </p>
          </div>

          <div>
            <label htmlFor="sa_payroll_open_duty_nudge_hours" className={LABEL}>Open-duty nudge threshold (hours)</label>
            <input
              id="sa_payroll_open_duty_nudge_hours"
              type="number"
              name="sa_payroll_open_duty_nudge_hours"
              min={1}
              max={72}
              step={1}
              defaultValue={initialOpenDutyNudgeHours}
              className={INPUT}
            />
            <p className="mt-1 text-xs text-gray-400">
              An SA whose duty Start has no End (or an End with no Start) older than this gets a
              personal reminder — hourly check, at most one reminder per open duty per day. Default: 14.
            </p>
          </div>

          <div>
            <label htmlFor="sa_payroll_idle_anomaly_pct" className={LABEL}>Idle % anomaly threshold</label>
            <input
              id="sa_payroll_idle_anomaly_pct"
              type="number"
              name="sa_payroll_idle_anomaly_pct"
              min={0}
              max={100}
              step={1}
              defaultValue={initialIdleAnomalyPct}
              className={INPUT}
            />
            <p className="mt-1 text-xs text-gray-400">
              An SA whose idle share of worked time reaches this percentage in the current period
              shows on the admin Anomalies card. 0 disables the card. Default: 60.
            </p>
          </div>
        </section>

        <section className="rounded-lg border border-gray-200 bg-white p-5 space-y-4">
          <div>
            <h2 className="text-sm font-semibold text-gray-800 mb-0.5">Payroll Periods</h2>
            <p className="text-xs text-gray-500">
              Open payroll periods close automatically each night once their end date plus the grace days below has passed.
              The official DMC can only be generated for a closed period.
            </p>
          </div>

          <div>
            <label htmlFor="payroll_period_auto_close_grace_days" className={LABEL}>Auto-close grace days</label>
            <input
              id="payroll_period_auto_close_grace_days"
              type="number"
              name="payroll_period_auto_close_grace_days"
              min={0}
              max={60}
              step={1}
              defaultValue={initialPeriodCloseGraceDays}
              className={INPUT}
            />
            <p className="mt-1 text-xs text-gray-400">
              Whole days after a period ends (0–60). A period ending 6 Nov with 5 days closes on the night of 12 Nov.
              A batch can override this on the Batches page. Default: 5.
            </p>
          </div>
        </section>

        <button
          type="submit"
          disabled={isPending || !canEdit}
          className={cn(TAP_MD, 'px-4 py-2 bg-blue-600 text-white text-sm font-medium rounded-lg hover:bg-blue-700 disabled:opacity-50')}
        >
          {isPending ? 'Saving…' : 'Save SA Payroll Settings'}
        </button>
      </fieldset>
    </form>
  )
}
