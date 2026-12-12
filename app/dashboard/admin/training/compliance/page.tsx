import { getTrainingGateMode, countGatedIncomplete } from '@/lib/training/gate-server'
import { TrainingGateSettingsCard } from '../TrainingGateSettingsCard'
import { RetroEnforcementSettingsCard } from '../RetroEnforcementSettingsCard'
import { RefresherReminderSettingsCard } from '../RefresherReminderSettingsCard'
import { getRetroCurricula, getRetroEnforcementImpact, getRetroExemptions } from '@/lib/training/retro-admin'
import { getRefresherDueSoonDays } from '@/lib/training/settings'
import { createAdminClient } from '@/lib/supabase/admin'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import ReadOnlyNotice from '@/components/master-lists/ReadOnlyNotice'

export const metadata = { title: 'Training Compliance' }


export const dynamic = 'force-dynamic'

export default async function TrainingCompliancePage() {
  // Layout gate (requireAdminSection('training')) already applied by the parent layout (VIEW only).
  // The setting actions need Training edit, so a view-only admin gets the cards disabled, not live.
  const canEdit = canEditSection(await getAdminAccess(), 'training')
  const [gateMode, gateCounts, retroCurricula, retroImpact, retroExemptions, dueSoonDays] = await Promise.all([
    getTrainingGateMode(),
    countGatedIncomplete(),
    getRetroCurricula(),
    getRetroEnforcementImpact(),
    getRetroExemptions(),
    getRefresherDueSoonDays(createAdminClient()),
  ])

  const enforcedCurricula = retroCurricula.filter((c) => c.retroEnforced).map((c) => ({ id: c.id, name: c.name }))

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
        <fieldset disabled={!canEdit} className="m-0 min-w-0 space-y-4 border-0 p-0">
        <TrainingGateSettingsCard
          mode={gateMode}
          inProcessIncomplete={gateCounts.inProcessIncomplete}
          deployedIncomplete={gateCounts.deployedIncomplete}
          hasPublishedRequired={gateCounts.hasPublishedRequired}
        />
        <RefresherReminderSettingsCard dueSoonDays={dueSoonDays} />
        <RetroEnforcementSettingsCard
          mode={retroImpact.mode}
          graceDays={retroImpact.graceDays}
          curricula={retroCurricula}
          impact={{ locked: retroImpact.locked, withinGrace: retroImpact.withinGrace, compliant: retroImpact.compliant, lockedGuards: retroImpact.lockedGuards }}
          exemptions={retroExemptions}
          enforcedCurricula={enforcedCurricula}
          scheduledHardAt={retroImpact.scheduledHardAt}
        />
        </fieldset>
      </div>
    </div>
  )
}
