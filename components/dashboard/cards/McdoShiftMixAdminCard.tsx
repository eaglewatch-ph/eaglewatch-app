import { CardShell } from '../CardShell'
import { TrendSparkline } from '../TrendSparkline'
import { getMcdoShiftMixData } from '@/lib/dashboard/actions/mcdo-shift-mix'

const DASHBOARD_HREF = '/dashboard/reports/securityassistant/mcdonalds/dashboard'

export async function McdoShiftMixAdminCard() {
  const d = await getMcdoShiftMixData()
  return (
    <CardShell
      cardKey="mcdo-shift-mix"
      title="McDo shift mix"
      subtitle="McDonald's manned posts by shift · today · ≥1 vacancy = amber, ≥5 = red"
      heroNum={d.vacancies}
      severity={d.severity}
      spanCols={4}
      viewAllHref={DASHBOARD_HREF}
      viewAllLabel="Open Dashboard →"
      asOfMs={d.asOfMs}
    >
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="inline-flex items-center gap-1 rounded-md bg-amber-50 px-2.5 py-1 text-amber-800">{d.dayPosts} Day</span>
        <span className="inline-flex items-center gap-1 rounded-md bg-indigo-50 px-2.5 py-1 text-indigo-800">{d.nightPosts} Night</span>
        <span className="inline-flex items-center gap-1 rounded-md bg-blue-50 px-2.5 py-1 text-blue-800">{d.manHours.toLocaleString('en-PH')} man-hrs/day</span>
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
