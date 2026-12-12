import { CardShell } from '@/components/dashboard/CardShell'
import { getSoundoffComplianceForDetachments } from '@/lib/dashboard/role-home/fetchers/soundoff-compliance'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function SoundoffComplianceCard({ ctx }: { ctx: RoleHomeContext }) {
  const { participating, avgPct, sitesBelowBar } = await getSoundoffComplianceForDetachments(ctx.detachmentIds)
  return (
    <CardShell
      cardKey="sup-soundoff-compliance"
      title="Sound-off (7-day)"
      subtitle="avg compliance"
      heroNum={avgPct === null ? '—' : `${avgPct}%`}
      severity={avgPct !== null && avgPct < 70 ? 'warn' : 'ok'}
      viewAllHref="/dashboard/supervisors-portal/daily-reports"
    >
      {participating === 0 ? (
        <p className="text-sm text-slate-500">No sites on the sound-off system.</p>
      ) : (
        <p className="text-sm text-slate-600">{participating} site{participating === 1 ? '' : 's'} · {sitesBelowBar} below 70%</p>
      )}
    </CardShell>
  )
}
