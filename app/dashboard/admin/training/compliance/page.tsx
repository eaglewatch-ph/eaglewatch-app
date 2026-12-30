import { getTrainingGateMode, countGatedIncomplete } from '@/lib/training/gate-server'
import { TrainingGateSettingsCard } from '../TrainingGateSettingsCard'
import { RetroEnforcementSettingsCard } from '../RetroEnforcementSettingsCard'
import { RefresherReminderSettingsCard } from '../RefresherReminderSettingsCard'
import { getRetroCurricula, getRetroEnforcementImpact, getRetroExemptions } from '@/lib/training/retro-admin'
import { getRefresherDueSoonDaysStrict } from '@/lib/training/settings'
import { createAdminClient } from '@/lib/supabase/admin'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import ReadOnlyNotice from '@/components/master-lists/ReadOnlyNotice'

export const metadata = { title: 'Training Compliance' }


export const dynamic = 'force-dynamic'

/** The preview's named list and its CSV travel in the page; the counts beside them are of everybody. */
const NAMED_LIMIT = 200

export default async function TrainingCompliancePage() {
  // Layout gate (requireAdminSection('training')) already applied by the parent layout (VIEW only).
  // The setting actions need Training edit, so a view-only admin gets the cards disabled, not live.
  const canEdit = canEditSection(await getAdminAccess(), 'training')
  // Each card's reads fail on their own: a lost one is said in that card's place, never shown as a zero beside a mode button.
  const [completionGate, dueSoonDays, enforcement] = await Promise.all([
    Promise.all([getTrainingGateMode(), countGatedIncomplete()])
      .then(([mode, counts]) => ({ mode, counts }))
      .catch((error: unknown) => {
        if (isNextRedirect(error)) throw error
        console.error('[training-compliance] the completion gate did not load', { error })
        return null
      }),
    getRefresherDueSoonDaysStrict(createAdminClient()).catch((error: unknown) => {
      if (isNextRedirect(error)) throw error
      console.error('[training-compliance] the reminder window did not load', { error })
      return null
    }),
    Promise.all([getRetroCurricula(), getRetroEnforcementImpact(), getRetroExemptions()])
      .then(([curricula, impact, exemptions]) => ({ curricula, impact, exemptions }))
      .catch((error: unknown) => {
        if (isNextRedirect(error)) throw error
        console.error('[training-compliance] the enforcement settings did not load', { error })
        return null
      }),
  ])

  return (
    <div className="p-4 md:p-6">
      <div className="max-w-3xl space-y-4">
        <div>
          <h1 className="text-lg font-semibold text-slate-900">Compliance &amp; enforcement</h1>
          <p className="text-sm text-slate-500">
            Control how unfinished onboarding and overdue re-certifications nudge or restrict guards. Duty
            surfaces — sound-off, DTR, settings, notifications, training — are never blocked.
          </p>
        </div>
        {!canEdit && (
          <ReadOnlyNotice>
            Read-only — your classification can view these settings but not change them.
          </ReadOnlyNotice>
        )}
        {/* One disabled fieldset per card (view-only admins see but cannot change), none around an alert: Retry only re-reads. */}
        <div className="flex flex-col gap-4">
          {completionGate ? (
            <fieldset disabled={!canEdit} className="contents">
              <TrainingGateSettingsCard
                mode={completionGate.mode}
                inProcessIncomplete={completionGate.counts.inProcessIncomplete}
                deployedIncomplete={completionGate.counts.deployedIncomplete}
                hasPublishedRequired={completionGate.counts.hasPublishedRequired}
              />
            </fieldset>
          ) : <LoadFailedAlert what="the completion gate" />}
          {dueSoonDays !== null ? (
            <fieldset disabled={!canEdit} className="contents">
              <RefresherReminderSettingsCard dueSoonDays={dueSoonDays} />
            </fieldset>
          ) : <LoadFailedAlert what="the reminder window" />}
          {enforcement ? (
            <fieldset disabled={!canEdit} className="contents">
              <RetroEnforcementSettingsCard
                mode={enforcement.impact.mode}
                graceDays={enforcement.impact.graceDays}
                curricula={enforcement.curricula}
                impact={{ locked: enforcement.impact.locked, withinGrace: enforcement.impact.withinGrace, compliant: enforcement.impact.compliant, lockedGuards: enforcement.impact.lockedGuards.slice(0, NAMED_LIMIT) }}
                exemptions={enforcement.exemptions}
                enforcedCurricula={enforcement.curricula.filter((c) => c.retroEnforced).map((c) => ({ id: c.id, name: c.name }))}
                scheduledHardAt={enforcement.impact.scheduledHardAt}
              />
            </fieldset>
          ) : <LoadFailedAlert what="the enforcement settings" />}
        </div>
      </div>
    </div>
  )
}
