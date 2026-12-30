import { CardShell } from '@/components/dashboard/CardShell'
import { CardItemList } from '@/components/dashboard/CardItemList'
import { getRecentIncidentsForDetachments } from '@/lib/dashboard/role-home/fetchers/incidents'
import { portalScopeHref } from '@/components/nav/portal-nav-config'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

const fmt = (d: string): string =>
  new Date(d).toLocaleDateString('en-PH', { month: 'short', day: 'numeric', timeZone: 'Asia/Manila' })

export default async function IncidentsCard({ ctx }: { ctx: RoleHomeContext }) {
  const incidents = await getRecentIncidentsForDetachments(ctx.detachmentIds, 7, 5)
  if (incidents.length === 0) return null
  const items = incidents.map((i) => ({
    id: i.id, name: i.type, subText: i.ref, rightLabel: fmt(i.date), rightSeverity: 'warn' as const,
  }))
  return (
    <CardShell cardKey="sup-incidents" title="Recent Incidents" subtitle="last 7 days"
      heroNum={incidents.length} severity="warn"
      viewAllHref={portalScopeHref('/dashboard/supervisors-portal/daily-reports', ctx.portalScope ?? {})}>
      <CardItemList items={items} maxVisible={5} />
    </CardShell>
  )
}
