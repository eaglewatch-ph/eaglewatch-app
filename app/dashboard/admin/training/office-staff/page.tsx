import Link from 'next/link'
import { loadTrainingDashboard } from '@/lib/training/dashboard-loader'
import TrainingDashboardClient from '../dashboard/TrainingDashboardClient'
import { getRequestNow } from '@/lib/datetime/request-now'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { cn } from '@/lib/utils'

export const metadata = { title: 'Office Staff Training' }

export const dynamic = 'force-dynamic'

/**
 * Office staff lens — head-office admins and managers, tracked apart from the
 * guard workforce.
 *
 * Why it exists: admins take ALL trainings (`resolveAdminCurriculumIds`), so
 * each one carries an enrollment for every active curriculum — including client
 * tracks like McDonald's they will never work a shift at, which sit permanently
 * incomplete. Mixed into the Onboarding roster they inflated the cohort count,
 * depressed the completion rate and appeared as overdue guards. So the loader
 * splits the two disjoint cohorts on `employees.status = 'office_staff'` and
 * this lens reports the office half, reusing the very same loader and table so
 * the two views cannot drift.
 *
 * Nudges are suppressed here (see TrainingDashboardClient's `audience` prop):
 * a nudge notifies the guard's supervisors, and an office record has no
 * detachment and therefore no supervisor to notify.
 */
// Search / module / track / sort are CLIENT-side filters over the full row set
// (see TrainingDashboardClient) — the server reads no params at all here.
export default async function OfficeStaffTrainingPage() {
  // One `now` for the loader AND the client's metric recomputation, so the
  // server-derived row states and the client-derived KPI cards can't disagree.
  const now = new Date(getRequestNow())
  // Layout gate (requireAdminSection('training')) already applied by the parent layout.
  const [list, access] = await Promise.all([
    loadTrainingDashboard({
      scopeDetachmentIds: null,
      // Office records carry no detachment, so there is nothing to filter by —
      // the lens deliberately offers no detachment picker.
      detachmentId: null,
      audience: 'office',
      now,
    }).catch((error: unknown) => {
      if (isNextRedirect(error)) throw error
      console.error('[office-staff-training] the training list did not load', { error })
      return null
    }),
    getAdminAccess(),
  ])
  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-6')}>
      <TrainingDashboardClient
        rows={list?.rows ?? []}
        loadFailed={!list}
        nowIso={now.toISOString()}
        noRequiredCurriculum={list?.noRequiredCurriculum}
        modules={list?.modules ?? []}
        initialDetachment={null}
        isAdminSurface
        audience="office"
        links={{ employees: canViewSection(access, 'human-resources'), detachments: false }}
        introSlot={
          <p className="text-sm text-muted-foreground">
            Admin and manager accounts get a training profile automatically and are enrolled in{' '}
            <span className="font-medium">every active track</span>, so they can take any course
            themselves. They are listed here rather than on the{' '}
            {/* tap-ok: inline prose link mid-sentence — 44px would break the paragraph */}
            <Link href="/dashboard/admin/training/dashboard" className="font-medium text-link hover:underline">
              Onboarding
            </Link>{' '}
            roster, which measures guard compliance. Automated nudges never target them.{' '}
            Their certificate renewals are split out the same way —{' '}
            {/* tap-ok: inline prose link mid-sentence — 44px would break the paragraph */}
            <Link href="/dashboard/admin/training/refreshers?audience=office" className="font-medium text-link hover:underline">
              office refreshers
            </Link>{' '}and{' '}
            {/* tap-ok: inline prose link mid-sentence — 44px would break the paragraph */}
            <Link href="/dashboard/admin/training/analytics?audience=office" className="font-medium text-link hover:underline">
              office analytics
            </Link>.
          </p>
        }
        exportParams={{ scope: null, detachmentId: null, audience: 'office' }}
      />
    </div>
  )
}
