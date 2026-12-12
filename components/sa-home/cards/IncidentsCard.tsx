import { createClient } from '@/lib/supabase/server'
import { CardShell } from '@/components/dashboard/CardShell'
import { CardItemList } from '@/components/dashboard/CardItemList'
import { getSaCriticalIncidents } from '@/lib/dashboard/role-home/fetchers/sa/incidents'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function IncidentsCard({ ctx }: { ctx: RoleHomeContext }) {
  const supabase = await createClient()
  const { open, latest } = ctx.employeeId
    ? await getSaCriticalIncidents(supabase, ctx.employeeId)
    : { open: 0, latest: [] }

  const items = latest.map((inc) => ({
    id: inc.id,
    name: inc.ref ?? inc.type ?? 'Incident',
    subText: [inc.risk, inc.resolved ? 'Resolved' : 'Open'].filter(Boolean).join(' · '),
    rightLabel: inc.resolved ? 'Resolved' : 'Open',
    rightSeverity: inc.resolved ? ('ok' as const) : ('warn' as const),
  }))

  return (
    <CardShell
      cardKey="sa-incidents"
      title="Critical incidents"
      subtitle="open"
      heroNum={open}
      severity={open > 0 ? 'warn' : 'ok'}
      viewAllHref="/dashboard/reports/securityassistant/critical-incident"
      spanCols={2}
    >
      <CardItemList
        items={items}
        emptyMessage="No critical incidents filed."
        maxVisible={5}
      />
    </CardShell>
  )
}
