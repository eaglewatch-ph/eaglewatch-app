'use client'
// app/dashboard/reports/securityassistant/payroll/stats/TrendsSection.tsx
// Multi-period trends: one row per SA, three sparklines (worked/idle/OT)
// across the last N periods (oldest → newest, current period last).

import { Sparkline } from '@/components/reports/sa-payroll/Sparkline'
import { formatMins } from '@/lib/sa-payroll/format'
import { HOURS_UNAVAILABLE_TITLE } from '@/lib/sa-payroll/stats'
import type { SaTrendRowData } from './types'

const SPARK = [
  { key: 'workedMins' as const, label: 'Worked', color: '#2a78d6' },
  { key: 'idleMins' as const, label: 'Idle', color: '#898781' },
  { key: 'otMins' as const, label: 'OT', color: '#c98500' },
]

export default function TrendsSection({ trends }: { trends: SaTrendRowData[] }) {
  if (trends.length === 0) return null
  const periodCodes = trends[0].points.map((p) => p.periodCode)
  return (
    <section className="rounded-xl border border-gray-200 bg-white p-3">
      <h2 className="text-sm font-semibold text-gray-900 mb-1">Trends — last {periodCodes.length} periods</h2>
      <p className="text-[11px] text-gray-500 mb-3">
        {periodCodes[0]} → {periodCodes[periodCodes.length - 1]} · dot marks the selected period
      </p>
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="bg-gray-50">
            <tr>
              <th className="px-2 py-2 text-left font-semibold text-gray-600">Security Assistant</th>
              {SPARK.map((s) => (
                <th key={s.key} className="px-2 py-2 text-left font-semibold text-gray-600">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-2 w-2 rounded-full" style={{ backgroundColor: s.color }} />
                    {s.label}
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {trends.map((t) => (
              <tr key={t.saId} className="border-t border-gray-100">
                <td className="px-2 py-2 font-medium text-gray-900 whitespace-nowrap">{t.name}</td>
                {SPARK.map((s) => {
                  // Periods whose ledger was incomplete are left out of the line (their zeros are placeholders). When the
                  // selected (last) period is one of them, no line is drawn: its dot would mark an older period.
                  const values = t.points.filter((p) => !p.unavailable).map((p) => p[s.key])
                  const missing = t.points.length - values.length
                  const lastPoint = t.points[t.points.length - 1]
                  if (!lastPoint || lastPoint.unavailable) {
                    return (
                      <td key={s.key} className="px-2 py-1.5">
                        <span className="tabular-nums text-gray-600" title={HOURS_UNAVAILABLE_TITLE}>
                          —<span className="sr-only"> {HOURS_UNAVAILABLE_TITLE}</span>
                        </span>
                      </td>
                    )
                  }
                  const latest = lastPoint[s.key]
                  return (
                    <td key={s.key} className="px-2 py-1.5">
                      <div className="flex items-center gap-2">
                        <Sparkline
                          values={values}
                          color={s.color}
                          label={`${t.name} ${s.label} across ${values.length} periods`}
                        />
                        <span className="tabular-nums text-gray-600">{formatMins(latest)}</span>
                        {missing > 0 && (
                          <span className="text-[10px] text-amber-700" title={HOURS_UNAVAILABLE_TITLE}>
                            {missing} period{missing === 1 ? '' : 's'} missing
                          </span>
                        )}
                      </div>
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}
