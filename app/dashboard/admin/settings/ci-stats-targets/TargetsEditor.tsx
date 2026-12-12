'use client'
// app/dashboard/admin/settings/ci-stats-targets/TargetsEditor.tsx
// Shape copied from the UIR twin (uir-stats-targets/TargetsEditor.tsx):
// useActionState + sonner toast, the whole thing inside a <fieldset disabled>
// when the viewer cannot edit settings. The five shares are entered as
// PERCENTAGES and stored as 0..1 decimals; the action does the conversion,
// and this is the only place a reader has to be told so, because a "0.8" in
// a box labelled "%" is how a target gets set to 0.8 %.
import { useActionState, useEffect } from 'react'
import { toast } from 'sonner'
import { saveCiStatsTargets } from '../actions'
import type { Targets } from '@/lib/ci-stats/types'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const LABEL = 'block text-sm font-medium text-gray-700 mb-1'
const INPUT = 'w-full rounded-lg border border-gray-300 px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500'

type FieldProps = { id: string; name: string; label: string; hint: string; defaultValue: string; type?: 'number' | 'date'; step?: string; min?: string; max?: string; suffix?: string }

function Field({ id, name, label, hint, defaultValue, type = 'number', step, min, max, suffix }: FieldProps) {
  return (
    <div>
      <label htmlFor={id} className={LABEL}>{label}</label>
      <div className="flex items-center gap-2">
        <input id={id} name={name} type={type} inputMode={type === 'date' ? undefined : 'decimal'} required
          defaultValue={defaultValue} step={step} min={min} max={max}
          className={cn(INPUT, TAP_MD, type === 'date' ? 'max-w-[200px]' : 'max-w-[160px]')} />
        {suffix && <span className="text-sm text-gray-500">{suffix}</span>}
      </div>
      <p className="mt-1 text-xs text-gray-400">{hint}</p>
    </div>
  )
}

const pct = (v: number) => String(Number((v * 100).toFixed(2)))

export default function TargetsEditor({ targets, canEdit = true }: { targets: Targets; canEdit?: boolean }) {
  const [state, formAction, isPending] = useActionState(saveCiStatsTargets, {})

  useEffect(() => {
    if (state?.success) toast.success('Targets saved.')
    if (state?.error) toast.error(state.error)
  }, [state])

  return (
    <form action={formAction} className="space-y-6">
      <fieldset disabled={!canEdit} className="contents space-y-6">
        <section className="space-y-5 rounded-lg border border-gray-200 bg-white p-5">
          <Field id="resolve_days" name="resolve_days" label="Resolve within (days)"
            hint="A case older than this is 'past target' on the board and in the digest."
            defaultValue={String(targets.resolve_days)} step="1" min="1" max="90" />
          <Field id="resolved_within_share" name="resolved_within_share_pct" label="Resolved within target" suffix="%"
            hint="Share of resolved cases that should meet the days above."
            defaultValue={pct(targets.resolved_within_share)} step="1" min="0" max="100" />
          <Field id="email_days" name="email_days" label="Email the client within (days of resolving)"
            hint="Awaiting-email cases older than this are flagged."
            defaultValue={String(targets.email_days)} step="1" min="0" max="30" />
          <Field id="filed_within_24h" name="filed_within_24h_pct" label="Filed within 24 h" suffix="%"
            hint="Share of incidents that should reach the app within a day of happening."
            defaultValue={pct(targets.filed_within_24h)} step="1" min="0" max="100" />
          <Field id="cctv_form" name="cctv_form_pct" label="CCTV request form on file when requested" suffix="%"
            hint=""
            defaultValue={pct(targets.cctv_form)} step="1" min="0" max="100" />
          <Field id="photo_rate" name="photo_rate_pct" label="Photos attached" suffix="%"
            hint=""
            defaultValue={pct(targets.photo_rate)} step="1" min="0" max="100" />
          <Field id="time_spent" name="time_spent_pct" label="Time spent filled" suffix="%"
            hint=""
            defaultValue={pct(targets.time_spent)} step="1" min="0" max="100" />
          <Field id="delivery_lag_from" name="delivery_lag_from" label="Measure resolved → emailed lag from" type="date"
            hint="The day after the August 2026 bulk catch-up send; earlier rows show '—'."
            defaultValue={targets.delivery_lag_from} />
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
