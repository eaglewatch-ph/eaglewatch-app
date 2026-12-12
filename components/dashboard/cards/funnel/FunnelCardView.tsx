// components/dashboard/cards/funnel/FunnelCardView.tsx
// Server component. Funnel bars (reuses HealthBarChart) + per-stage conversion labels + close-the-loop footer.
import Link from 'next/link'
import { HealthBarChart, type HealthBarChartRow, type BarSeries } from '@/components/dashboard/charts/HealthBarChart'
import { fmtPct, type FunnelSummary } from '@/lib/dashboard/website-funnel/types'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export function FunnelCardView({ summary }: { summary: FunnelSummary }) {
  if (summary.total === 0) {
    return <p className="text-xs text-gray-400 mt-2">No leads yet — they'll appear here as the site collects them.</p>
  }
  const rows: HealthBarChartRow[] = summary.stages.map((s) => ({ stage: s.label, count: s.reach }))
  const series: BarSeries[] = [{ dataKey: 'count', label: 'Leads', color: 'hsl(var(--chart-1))' }]

  const tabHref = summary.kind === 'sales'
    ? '/dashboard/admin/website-leads?tab=inquiries'
    : '/dashboard/admin/website-leads?tab=applications'
  const wonWord = summary.kind === 'sales' ? 'won' : 'hired'
  const setupWord = summary.kind === 'sales' ? 'set up as detachments' : 'added as employees'
  const actionWord = summary.kind === 'sales' ? 'set up' : 'add'

  return (
    <div>
      <HealthBarChart rows={rows} xKey="stage" series={series} layout="vertical" height={150} />
      <div className="mt-2 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-gray-500">
        {summary.stages.filter((s) => s.conversionPct != null).map((s) => (
          <span key={s.stage}>{s.label} <span className="font-semibold text-gray-700">→{fmtPct(s.conversionPct)}</span></span>
        ))}
      </div>
      <div className="mt-2 pt-2 border-t border-dashed border-gray-200 text-[12px] text-gray-700">
        {summary.wonTotal} {wonWord} · {summary.loopClosedCount} {setupWord}
        {summary.loopOpenCount > 0 && (
          <> · <Link href={tabHref} className={cn('inline-flex items-center md:inline font-semibold text-amber-700 hover:underline', TAP_MD)}><span aria-hidden="true">⚠ </span>{summary.loopOpenCount} not yet — {actionWord} →</Link></>
        )}
      </div>
    </div>
  )
}
