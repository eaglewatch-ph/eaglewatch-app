import { CardShell } from '../CardShell'
import { TrendSparkline } from '../TrendSparkline'
import { getPsShiftMixData } from '@/lib/dashboard/actions/ps-shift-mix'

const DASHBOARD_HREF = '/dashboard/reports/securityassistant/planet-sports/dashboard'

export async function PsShiftMixAdminCard() {
  const d = await getPsShiftMixData()
  return (
    <CardShell
      cardKey="ps-shift-mix"
      title="PS shift mix"
      subtitle="Planet Sports manned posts · today · ≥1 vacancy = amber, ≥3 = red"
      heroNum={d.vacancies}
      severity={d.severity}
      spanCols={4}
      viewAllHref={DASHBOARD_HREF}
      viewAllLabel="Open Dashboard →"
      asOfMs={d.asOfMs}
    >
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="inline-flex items-center gap-1 rounded-md bg-blue-50 px-2.5 py-1 text-blue-800">{d.manHours.toLocaleString('en-PH')} man-hrs/day</span>
        <span className="inline-flex items-center gap-1 rounded-md bg-amber-50 px-2.5 py-1 text-amber-800">{d.netRelievers} relievers</span>
        {d.dqCount > 0 && (
          <span className="inline-flex items-center gap-1 rounded-md bg-rose-50 px-2.5 py-1 text-rose-800">{d.dqCount} data-quality</span>
        )}
        <span className="text-gray-500">— {d.totalPosts} posts · {d.distinctStores} stores</span>
      </div>
      {d.spark.filter((p) => p != null).length >= 3 && (
        <div className="mt-2">
          <TrendSparkline points={d.spark} width={100} height={16} />
        </div>
      )}
    </CardShell>
  )
}
