'use client'

import { useActionState, useEffect } from 'react'
import { toast } from 'sonner'
import { saveDisciplineAutonudgeSettings } from './actions'
import DisciplineNudgeTestButton from './DisciplineNudgeTestButton'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const LABEL = 'block text-sm font-medium text-gray-700 mb-1'
const INPUT = cn('w-full max-w-[140px] border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500', TAP_MD)

export default function DisciplineAutonudgeSettingsForm({
  initialEnabled,
  initialAutonudgeDays,
  initialEscalationDays,
  canEdit = true,
}: {
  initialEnabled: boolean
  initialAutonudgeDays: string
  initialEscalationDays: string
  canEdit?: boolean
}) {
  const [state, formAction, isPending] = useActionState(saveDisciplineAutonudgeSettings, {})

  useEffect(() => {
    if (state?.success) toast.success('Discipline auto-nudge settings saved.')
    if (state?.error) toast.error(state.error)
  }, [state])

  return (
    <form action={formAction} className="space-y-6">
      <fieldset disabled={!canEdit} className="contents space-y-6">
        <section className="rounded-lg border border-gray-200 bg-white p-5 space-y-4">
          <div>
            <h2 className="text-sm font-semibold text-gray-800 mb-0.5">Stalled-case auto-nudge</h2>
            <p className="text-xs text-gray-500">
              A daily check that automatically nudges the discipline team about an IAS case with
              no action recorded, and escalates to the department manager if it stays unactioned.
            </p>
          </div>

          <div className="flex items-start gap-3">
            {/* tap-ok: native checkbox — the sibling <label htmlFor> below carries TAP_MD and forwards the tap (trap 3: items-start row, checkbox is a replaced element, only the label-becomes-the-row answer works) */}
            <input
              id="discipline_autonudge_enabled"
              type="checkbox"
              name="discipline_autonudge_enabled"
              defaultChecked={initialEnabled}
              className="mt-0.5 h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
            />
            <div>
              <label htmlFor="discipline_autonudge_enabled" className={cn(TAP_MD, 'flex items-center text-sm font-medium text-gray-700')}>
                Enable daily auto-nudge
              </label>
              <p className="text-xs text-gray-400 mt-0.5">
                When on, the app auto-nudges each stalled case once and escalates unresolved ones.
                Default: off. (The manual &ldquo;Nudge&rdquo; buttons work regardless of this setting.)
              </p>
            </div>
          </div>

          <div>
            <label htmlFor="discipline_autonudge_days" className={LABEL}>Auto-nudge after (days since filed)</label>
            <input
              id="discipline_autonudge_days"
              type="number"
              name="discipline_autonudge_days"
              min={1}
              max={60}
              step={1}
              defaultValue={initialAutonudgeDays}
              className={INPUT}
            />
            <p className="mt-1 text-xs text-gray-400">
              How many days after a case is filed (with no action) before the first auto-nudge. Default: 3.
            </p>
          </div>

          <div>
            <label htmlFor="discipline_escalation_days" className={LABEL}>Escalate after (days since auto-nudge)</label>
            <input
              id="discipline_escalation_days"
              type="number"
              name="discipline_escalation_days"
              min={1}
              max={60}
              step={1}
              defaultValue={initialEscalationDays}
              className={INPUT}
            />
            <p className="mt-1 text-xs text-gray-400">
              How many days after the auto-nudge, if the case is still unactioned, before escalating
              to the department manager. Default: 3.
            </p>
          </div>

          <DisciplineNudgeTestButton disabled={!canEdit} />
        </section>

        <button
          type="submit"
          disabled={isPending || !canEdit}
          className={cn(TAP_MD, 'px-4 py-2 bg-blue-600 text-white text-sm font-medium rounded-lg hover:bg-blue-700 disabled:opacity-50')}
        >
          {isPending ? 'Saving…' : 'Save Auto-nudge Settings'}
        </button>
      </fieldset>
    </form>
  )
}
