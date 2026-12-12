import { CardShell } from '@/components/dashboard/CardShell'
import { TrendSparkline } from '@/components/dashboard/TrendSparkline'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function NewCasesCard({ ctx }: { ctx: RoleHomeContext }) {
  const k = ctx.do?.kpis
  const newCasesWindow = k?.newCasesWindow ?? 0
  const newCasesDeviation = k?.newCasesDeviation ?? 0
  const newCasesRbtd = k?.newCasesRbtd ?? 0
  const newCasesSparkline: Array<number | null> = k?.newCasesSparkline ?? []
  const prevWindow = k?.prevWindow ?? 0
  const deltaCount = k?.deltaCount ?? 0
  const deltaPct = k?.deltaPct ?? 0

  // Volume trend vs the previous equal-length window. More new cases = worse
  // (red, matching the discipline-cases KpiBand "Vs previous window" tile).
  // No baseline (prevWindow === 0) → "—", never a misleading 0% delta.
  const delta =
    prevWindow === 0
      ? { text: 'No prior-window baseline', cls: 'text-gray-400' }
      : deltaCount > 0
        ? { text: `▲ +${deltaCount} (+${deltaPct}%) vs previous window`, cls: 'text-red-600' }
        : deltaCount < 0
          ? { text: `▼ ${deltaCount} (${deltaPct}%) vs previous window`, cls: 'text-emerald-600' }
          : { text: 'No change vs previous window', cls: 'text-gray-400' }

  return (
    <CardShell
      cardKey="do-new-cases"
      title="New cases"
      subtitle={`Deviation ${newCasesDeviation} · RBTD ${newCasesRbtd}`}
      heroNum={newCasesWindow}
      severity="ok"
      viewAllHref="/dashboard/admin/discipline-cases"
      spanCols={2}
    >
      <div className="flex items-center gap-3 mt-1">
        <span className="sr-only">
          Monthly new-case trend: {newCasesSparkline.map((v, i) => `month ${i + 1}: ${v ?? 0}`).join(', ')}
        </span>
        <TrendSparkline
          points={newCasesSparkline}
          width={120}
          height={24}
          color="text-blue-500"
        />
        {newCasesSparkline.filter((p) => p != null).length < 3 && (
          <p className="text-xs text-gray-400">Not enough data yet.</p>
        )}
      </div>
      <p className={`text-sm mt-1 ${delta.cls}`}>{delta.text}</p>
    </CardShell>
  )
}
