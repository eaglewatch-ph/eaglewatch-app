import { CardShell } from '../CardShell'
import { getDdoComplianceData } from '@/lib/dashboard/actions/ddo-compliance'

export async function DdoComplianceCard() {
  const d = await getDdoComplianceData()
  return (
    <CardShell
      cardKey="ddo-compliance"
      title="DDO compliance"
      subtitle="Sites missing this month's Duty Detail Order · ≥1 overdue = red"
      heroNum={d.overdue}
      severity={d.severity}
      spanCols={4}
      viewAllHref="/dashboard/admin/materials/duty-detail-order"
      viewAllLabel="Open command center →"
      asOfMs={d.asOfMs}
    >
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="inline-flex items-center gap-1 rounded-md bg-emerald-50 px-2.5 py-1 text-emerald-800">{d.current} Current</span>
        <span className="inline-flex items-center gap-1 rounded-md bg-amber-50 px-2.5 py-1 text-amber-800">{d.due} Due</span>
        <span className="inline-flex items-center gap-1 rounded-md bg-rose-50 px-2.5 py-1 text-rose-800">{d.overdue} Overdue</span>
        <span className="text-gray-500">— {d.current} of {d.total} filed this month</span>
      </div>
    </CardShell>
  )
}
