import { Suspense } from 'react'
import Link from 'next/link'
import { RetroLockedNotice } from './RetroLockedNotice'
import { ensureEnrollments } from './actions'
import { getGuardPortalHome, isAdminViewer } from './loader'
import { PortalHome } from './PortalHome'
import { getTrainingGateState } from '@/lib/training/gate-server'
import { TrainingGatePortalNotice } from './TrainingGatePortalNotice'
import TrainingReturnLink from './TrainingReturnLink'
import { ensureAdminTrainingProfile } from '@/lib/training/office-staff'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'My Training' }


export default async function TrainingHomePage({
  searchParams,
}: {
  searchParams: Promise<{ as?: string }>
}) {
  const { as } = await searchParams
  // Don't provision/enroll (writes) when an admin previews another guard read-only.
  // The provisioned id is threaded into the reads below so a brand-new admin
  // office record renders on its FIRST load (the cookie-client self-resolve can
  // lag the service-role insert within the same request).
  let provisionedEmployeeId: string | null = null
  if (!as) {
    provisionedEmployeeId = await ensureAdminTrainingProfile() // idempotent; creates an office record for admins w/o an employee
    await ensureEnrollments(provisionedEmployeeId ?? undefined) // idempotent; safe to ignore the result here
  }

  // Skip the gate read for admin preview (resolves the admin, not the previewed
  // guard, and admins are never gated — the notice would be meaningless).
  const [home, gate] = await Promise.all([
    getGuardPortalHome(as, provisionedEmployeeId ?? undefined),
    as ? Promise.resolve(null) : getTrainingGateState(),
  ])

  const notice = gate ? (
    <TrainingGatePortalNotice
      locked={gate.locked}
      showBanner={gate.showBanner}
      daysRemaining={gate.daysRemaining}
      deadlinePassed={gate.deadlinePassed}
    />
  ) : null

  // Where the hard lock intercepted them, if it did. Skipped for admin preview
  // for the same reason as the gate read above — admins are never gated.
  const returnLink = gate ? <TrainingReturnLink locked={gate.locked} /> : null

  // Same admin-preview skip as the gate read above (resolves the admin, not the
  // previewed guard). Suspense lets the notice stream without blocking the portal.
  const retroNotice = as ? null : (
    <Suspense fallback={null}>
      <RetroLockedNotice />
    </Suspense>
  )

  if (!home) {
    const admin = await isAdminViewer()
    return (
      <div className="space-y-4">
        {retroNotice}
        {notice}
        {returnLink}
        <div className="rounded-2xl border bg-white p-6 text-sm text-slate-600">
          {admin ? (
            <>
              No training profile is linked to your account. To see what guards see, open the{' '}
              {/* tap-ok: inline prose link mid-sentence — an admin-only fallback message. */}
              <Link href="/dashboard/admin/training" className="font-medium text-indigo-600 hover:underline">
                authoring page
              </Link>{' '}
              and use <span className="font-medium">"Preview as guard."</span>
            </>
          ) : (
            <>No training profile is linked to your account yet. If you believe this is an error, contact HR.</>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      {retroNotice}
      {notice}
      {returnLink}
      <PortalHome home={home} previewAs={home.preview ? as : undefined} today={getRequestTodayPHT()} nowMs={getRequestNow()} />
    </div>
  )
}
