'use client'

import { HealthBarChart } from '@/components/dashboard/charts/HealthBarChart'
import type { MonthlyCaseRow } from './lib/types'

export function MonthlyCasesChart({ rows }: { rows: MonthlyCaseRow[] }) {
  const hasData = rows.some((r) => r.deviation > 0 || r.rbtd > 0)
  return (
    <div className="rounded-xl border border-gray-200 bg-white p-4">
      <div className="flex items-baseline justify-between mb-2">
        <h3 className="text-sm font-semibold text-gray-900">Monthly cases</h3>
        {!hasData && <span className="text-xs text-gray-400">No cases yet</span>}
      </div>
      <HealthBarChart
        rows={rows.map((r) => ({ month: r.monthLabel, deviation: r.deviation, rbtd: r.rbtd }))}
        xKey="month"
        stacked
        height={220}
        series={[
          { dataKey: 'deviation', label: 'Manpower Deviation', color: '#6366f1' },
          { dataKey: 'rbtd', label: 'RBTD', color: '#f59e0b' },
        ]}
      />
    </div>
  )
}
