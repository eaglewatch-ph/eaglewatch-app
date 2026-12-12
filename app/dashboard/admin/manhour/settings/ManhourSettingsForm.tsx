'use client'
// ManhourSettingsForm — client form for Manhour section settings.
// Mirrors the pattern from app/dashboard/admin/settings/SettingsForm.tsx:
// a controlled form that calls saveSettings via useActionState.

import { useActionState } from 'react'
import { saveManhourSettings } from './actions'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const LABEL = 'block text-sm font-medium text-gray-700 mb-1'
const INPUT = 'w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500'

export default function ManhourSettingsForm({
  currentSlaHours,
  canEdit = false,
}: {
  currentSlaHours: number
  /** Manhour-section edit right (classification axis), computed server-side in
   *  page.tsx via canEditSection. Defaults to false so a missing prop fails
   *  closed. saveManhourSettings is gated on requireSectionEdit('manhour'), so
   *  without this the input + Save render live and fail on submit. */
  canEdit?: boolean
}) {
  const [state, formAction, isPending] = useActionState(saveManhourSettings, {})

  return (
    <form action={formAction} className="space-y-6">
      {/* The disabled fieldset is the repo idiom for a read-only settings form
          (SaPayrollSettingsForm / CiSharingSettingsForm) — one `disabled`
          disables every nested input and the submit button, and `contents`
          keeps the surrounding spacing layout intact. */}
      <fieldset disabled={!canEdit} className="contents space-y-6">
      <section className="rounded-lg border border-gray-200 bg-white p-5 space-y-4">
        {!canEdit && (
          <p className="text-xs text-gray-500 italic">
            Read-only access for your classification — you can view these settings but not change them.
          </p>
        )}
        <div>
          <h2 className="text-sm font-semibold text-gray-800 mb-0.5">
            Crosscheck Due-Process SLA
          </h2>
          <p className="text-xs text-gray-500">
            How many hours a Detachment Commander has to submit a justification after a
            Crosscheck reconciliation run before the admin is shown the &ldquo;SLA elapsed&rdquo;
            warning in the reconcile queue.
          </p>
        </div>

        <div>
          <label htmlFor="crosscheck_supervisor_response_sla_hours" className={LABEL}>
            Supervisor Response SLA (hours)
          </label>
          <div className="flex items-center gap-3">
            <input
              id="crosscheck_supervisor_response_sla_hours"
              type="number"
              name="crosscheck_supervisor_response_sla_hours"
              min={1}
              max={720}
              step={1}
              defaultValue={currentSlaHours}
              className={cn(INPUT, 'max-w-[120px]', TAP_MD)}
            />
            <span className="text-sm text-gray-500">
              hours&nbsp;&nbsp;(default&nbsp;72 = 3 days)
            </span>
          </div>
          <p className="mt-1 text-xs text-gray-400">
            The SLA clock starts at the batch&rsquo;s <em>dar_reconciled_at</em> timestamp.
            After this window, the admin queue marks the violation&nbsp;
            &ldquo;no response — SLA elapsed&rdquo; and the Escalate button becomes the
            appropriate next step.
          </p>
        </div>
      </section>

      {state?.error && (
        <p className="text-sm text-red-600">{state.error}</p>
      )}
      {state?.success && (
        <p className="text-sm text-green-600">Settings saved.</p>
      )}

      <div className="flex gap-3">
        <button
          type="submit"
          disabled={isPending || !canEdit}
          className={cn(
            'px-4 py-2 bg-blue-600 text-white text-sm font-medium rounded-lg hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed',
            TAP_MD,
          )}
        >
          {isPending ? 'Saving…' : 'Save Manhour Settings'}
        </button>
      </div>
      </fieldset>
    </form>
  )
}
