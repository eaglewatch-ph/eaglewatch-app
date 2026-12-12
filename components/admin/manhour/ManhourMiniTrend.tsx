'use client'
// components/admin/manhour/ManhourMiniTrend.tsx — compact biometric violation
// trend chart for the Manhour compliance overview. Reuses CrosscheckTrendChart.
import Link from 'next/link'
import { CrosscheckTrendChart } from '@/components/admin/manhour/CrosscheckTrendChart'
import type { Series } from '@/lib/manhour/crosscheck-trend'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

type Props = {
  series: Series[]
  buckets: string[]
}

export function ManhourMiniTrend({ series, buckets }: Props) {
  const hasData = series.length > 0 && series.some((s) => s.points.some((p) => p.count > 0))

  return (
    <div className="rounded-lg border border-gray-200 bg-white p-4 flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-gray-900">Biometric violation trend</h3>
        <Link
          href="/dashboard/admin/manhour/crosscheck-trends"
          className={cn('inline-flex items-center md:inline text-xs text-indigo-600 hover:underline whitespace-nowrap', TAP_MD)}
        >
          View Crosscheck Trends →
        </Link>
      </div>

      {hasData ? (
        <div className="h-48">
          <CrosscheckTrendChart
            series={series}
            buckets={buckets}
            metric="count"
            groupBy="detachment"
          />
        </div>
      ) : (
        <div className="flex h-48 items-center justify-center text-sm text-gray-400">
          No violation data in the last 8 periods.
        </div>
      )}
    </div>
  )
}
