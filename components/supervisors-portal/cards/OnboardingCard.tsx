import { CardShell } from '@/components/dashboard/CardShell'
import { getOnboardingForDetachments } from '@/lib/dashboard/role-home/fetchers/onboarding'
import { portalScopeHref } from '@/components/nav/portal-nav-config'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function OnboardingCard({ ctx }: { ctx: RoleHomeContext }) {
  const { total, newGuard, ojt, interview } = await getOnboardingForDetachments(ctx.detachmentIds)
  if (total === 0) return null
  return (
    <CardShell cardKey="sup-onboarding" title="Onboarding" subtitle="in the pipeline"
      heroNum={total} severity="ok" viewAllHref={portalScopeHref('/dashboard/supervisors-portal/roster', ctx.portalScope ?? {})}>
      <p className="text-sm text-slate-600">{newGuard} new · {ojt} OJT · {interview} interview</p>
    </CardShell>
  )
}
