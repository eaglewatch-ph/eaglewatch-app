// components/dashboard/cards/funnel/FunnelHeroSlot.tsx
// Server component. Big overall-conversion %, win/loss chips, throughput sparkline, open/unassigned line.
import { TrendSparkline } from '@/components/dashboard/TrendSparkline'
import { fmtPct, type FunnelSummary } from '@/lib/dashboard/website-funnel/types'

export function FunnelHeroSlot({ summary }: { summary: FunnelSummary }) {
  const wonLabel = summary.kind === 'sales' ? 'Won' : 'Hired'
  const lostLabel = summary.kind === 'sales' ? 'Lost' : 'Rejected'
  const points = summary.throughput.slice(-12).map((b) => b.created)
  return (
    <div className="flex items-center gap-3">
      <div>
        <div className="text-3xl font-bold text-gray-900 leading-none">{fmtPct(summary.overallConversionPct)}</div>
        <div className="text-[11px] text-gray-500 mt-0.5">{summary.kind === 'sales' ? 'new → won' : 'new → hired'}</div>
      </div>
      <div className="flex flex-col gap-1">
        <div className="flex gap-1">
          <span className="text-[11px] font-semibold rounded-full px-2 py-0.5 bg-green-100 text-green-700">{wonLabel} {summary.wonTotal}</span>
          <span className="text-[11px] font-semibold rounded-full px-2 py-0.5 bg-red-100 text-red-700">{lostLabel} {summary.lostTotal}</span>
        </div>
        <div className="text-[11px] text-gray-500">{summary.openTotal} open · {summary.unassignedOpen} unassigned</div>
      </div>
      <div className="ml-auto"><TrendSparkline points={points} width={84} height={26} color="text-blue-500" /></div>
    </div>
  )
}
