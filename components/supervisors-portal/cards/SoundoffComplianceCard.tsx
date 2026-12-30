import { CardShell } from '@/components/dashboard/CardShell'
import { getSoundoffComplianceForDetachments } from '@/lib/dashboard/role-home/fetchers/soundoff-compliance'
import { portalScopeHref } from '@/components/nav/portal-nav-config'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function SoundoffComplianceCard({ ctx }: { ctx: RoleHomeContext }) {
  const { participating, avgPct, sitesBelowBar } = await getSoundoffComplianceForDetachments(ctx.detachmentIds)
  if (participating === 0) return null
  return (
    <CardShell
      cardKey="sup-soundoff-compliance"
      title="Sound-off (7-day)"
      subtitle="avg compliance"
      heroNum={avgPct === null ? '—' : `${avgPct}%`}
      severity={avgPct !== null && avgPct < 70 ? 'warn' : 'ok'}
      viewAllHref={portalScopeHref('/dashboard/supervisors-portal/daily-reports', ctx.portalScope ?? {})}
    >
      <p className="text-sm text-slate-600">{participating} site{participating === 1 ? '' : 's'} · {sitesBelowBar} below 70%</p>
    </CardShell>
  )
}
