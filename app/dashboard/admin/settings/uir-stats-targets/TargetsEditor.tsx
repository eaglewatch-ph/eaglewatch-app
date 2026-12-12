'use client'
// app/dashboard/admin/settings/uir-stats-targets/TargetsEditor.tsx
// Shape copied from UirSharingSettingsForm: useActionState + sonner toast, the
// whole thing inside a <fieldset disabled> when the viewer cannot edit settings.
// The three shares are entered as PERCENTAGES and stored as 0..1 decimals; the
// action does the conversion, and this is the only place a reader has to be told
// so, because a "0.8" in a box labelled "%" is how a target gets set to 0.8 %.
import { useActionState, useEffect } from 'react'
import { toast } from 'sonner'
import { saveUirStatsTargets } from '../actions'
import type { UirStatsTargets } from '@/lib/uir-stats/targets'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const LABEL = 'block text-sm font-medium text-gray-700 mb-1'
const INPUT = 'w-full rounded-lg border border-gray-300 px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500'

type FieldProps = { id: string; name: string; label: string; hint: string; defaultValue: string; step: string; min: string; max?: string; suffix?: string }

function Field({ id, name, label, hint, defaultValue, step, min, max, suffix }: FieldProps) {
  return (
    <div>
      <label htmlFor={id} className={LABEL}>{label}</label>
      <div className="flex items-center gap-2">
        <input id={id} name={name} type="number" inputMode="decimal" required
          defaultValue={defaultValue} step={step} min={min} max={max}
          className={cn(INPUT, TAP_MD, 'max-w-[160px]')} />
        {suffix && <span className="text-sm text-gray-500">{suffix}</span>}
      </div>
      <p className="mt-1 text-xs text-gray-400">{hint}</p>
    </div>
  )
}

const pct = (v: number) => String(Number((v * 100).toFixed(2)))

export default function TargetsEditor({ targets, canEdit = true }: { targets: UirStatsTargets; canEdit?: boolean }) {
  const [state, formAction, isPending] = useActionState(saveUirStatsTargets, {})

  useEffect(() => {
    if (state?.success) toast.success('Targets saved.')
    if (state?.error) toast.error(state.error)
  }, [state])

  return (
    <form action={formAction} className="space-y-6">
      <fieldset disabled={!canEdit} className="contents space-y-6">
        <section className="space-y-5 rounded-lg border border-gray-200 bg-white p-5">
          <Field id="per_guard_day" name="per_guard_day" label="UIRs per guard-day"
            hint="The two-a-day rule. Drives the per-guard-day gauge and the amber figure in the guard leaderboards."
            defaultValue={String(targets.perGuardDay)} step="0.1" min="0.1" max="100" />
          <Field id="within_24h_pct" name="within_24h_pct" label="Decided within 24 hours" suffix="%"
            hint="Share of decided reports that should get a decision inside a day."
            defaultValue={pct(targets.within24h)} step="1" min="0" max="100" />
          <Field id="photo_rate_pct" name="photo_rate_pct" label="Reports with photos" suffix="%"
            hint="Share of reports that should carry at least one photo."
            defaultValue={pct(targets.photoRate)} step="1" min="0" max="100" />
          <Field id="agency_notified_rb_pct" name="agency_notified_rb_pct" label="Red and Blue reports with the agency notified" suffix="%"
            hint="Applies only to Code Red and Code Blue reports. 100 % is the intended setting."
            defaultValue={pct(targets.agencyNotifiedRb)} step="1" min="0" max="100" />
          <Field id="pending_alert" name="pending_alert" label="Pending alert level"
            hint="A Security Assistant carrying more waiting reports than this is highlighted, and the pending-over-time chart draws its dashed line here."
            defaultValue={String(targets.pendingAlert)} step="1" min="1" />
        </section>

        <div className="flex gap-3">
          <button type="submit" disabled={isPending || !canEdit}
            className={cn(TAP_MD, 'rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50')}>
            {isPending ? 'Saving…' : 'Save Targets'}
          </button>
        </div>
      </fieldset>
    </form>
  )
}
