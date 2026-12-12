'use client'

import { useRouter, usePathname } from 'next/navigation'
import { useMemo, useState, type FormEvent } from 'react'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ROW_MD } from '@/lib/ui/tap-target'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import { DeploymentReportChart } from './DeploymentReportChart'
import { DeploymentTrendChart } from './DeploymentTrendChart'
import DeploymentDrilldownSheet from './DeploymentDrilldownSheet'
import type { ColumnDef } from '@/lib/dashboard/csv-export'
import type { DeploymentStats, DeploymentCategory } from '@/lib/movements/deployment-category'
import { dailyDeploymentSeries } from '@/lib/movements/deployment-drilldown'
import type { DeploymentRow, DrilldownSelection } from '@/lib/movements/deployment-drilldown'
import { DEPLOYMENT_ROWS_CEILING } from '@/lib/movements/deployment-rows'

export type DeploymentReportCsvRow = {
  category: string
  origin: string
  priorStatus: string | null
  detachmentChanged: boolean
  distinct: number
  total: number
}

const MAX_TREND_DAYS = 1100 // ~3 years of daily points; beyond this the chart is unreadable and heavy

const CSV_COLUMNS: ColumnDef<DeploymentReportCsvRow>[] = [
  { label: 'Category',          field: 'category' },
  { label: 'Origin',            field: 'origin' },
  { label: 'Distinct guards',   field: 'distinct' },
  { label: 'Total deployments', field: 'total' },
]

export default function DeploymentReportView({
  stats, distinctGuards, from, to, det, csvRows, rows, truncated,
}: {
  stats: DeploymentStats
  distinctGuards: number
  from: string
  to: string
  det: string | null
  csvRows: DeploymentReportCsvRow[]
  rows: DeploymentRow[]
  truncated: boolean
}) {
  const router = useRouter()
  const pathname = usePathname()
  const [f, setF] = useState(from)
  const [t, setT] = useState(to)
  const [d, setD] = useState(det ?? '')
  // Only populated once the user re-selects a detachment in this session —
  // the picker self-resolves the URL-rehydrated name internally but doesn't
  // surface it via onChange, so an initial-load name isn't cheaply available.
  const [dName, setDName] = useState<string | undefined>(undefined)
  const [selection, setSelection] = useState<DrilldownSelection | null>(null)
  const trend = useMemo(() => dailyDeploymentSeries(rows, from, to), [rows, from, to])

  function apply(e: FormEvent) {
    e.preventDefault()
    const p = new URLSearchParams({ from: f, to: t })
    if (d) p.set('det', d)
    router.push(`${pathname}?${p.toString()}`)
  }

  const chartData = [
    { origin: 'Back to Duty', total: stats.backToDuty.total, key: 'back_to_duty' },
    { origin: 'Fresh',        total: stats.fresh.total,       key: 'fresh' },
    { origin: 'Transferred',  total: stats.transferred.total, key: 'transferred' },
    { origin: 'Other',        total: stats.other.total,       key: 'other' },
  ]
  const categoryTotals: Record<string, number> = {
    back_to_duty: stats.backToDuty.total, fresh: stats.fresh.total,
    transferred: stats.transferred.total, other: stats.other.total,
  }
  const selectRow = (r: DeploymentReportCsvRow) =>
    setSelection({ kind: 'origin', priorStatus: r.priorStatus, detachmentChanged: r.detachmentChanged })

  return (
    <div className="space-y-4">
      {truncated && (
        <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          Window too large — counts reflect the newest {DEPLOYMENT_ROWS_CEILING.toLocaleString('en-US')} deployments. Narrow the date range for exact figures.
        </div>
      )}
      <form onSubmit={apply} className="flex flex-wrap items-end gap-2 text-sm">
        <label className="flex flex-col gap-1">
          <span className="text-xs text-gray-500">From</span>
          <input type="date" value={f} onChange={(e) => setF(e.target.value)} className={cn('rounded border border-gray-300 px-2 py-1 text-base md:text-xs', TAP_MD)} />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-gray-500">To</span>
          <input type="date" value={t} onChange={(e) => setT(e.target.value)} className={cn('rounded border border-gray-300 px-2 py-1 text-base md:text-xs', TAP_MD)} />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-gray-500">Detachment</span>
          <DetachmentPicker
            name="det_filter"
            defaultValue={det ?? ''}
            placeholder="All detachments"
            className="w-[220px] text-xs"
            recentKey="gm-filter"
            searchOpts={{ activeOnly: false }}
            onChange={(dObj) => { setD(dObj?.id ?? ''); setDName(dObj?.name ?? undefined) }}
          />
        </label>
        <button type="submit" className={cn('rounded bg-green-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-green-700', TAP_MD)}>Apply</button>
        <div className="ml-auto">
          <ListExportMenu label="Deployment Report" csv={{ filename: `deployment-report-${from}_${to}.csv`, rows: csvRows, columns: CSV_COLUMNS }} />
        </div>
      </form>

      <div className="flex flex-wrap gap-4">
        <button
          type="button"
          onClick={() => setSelection({ kind: 'all' })}
          disabled={stats.total === 0}
          className={cn('rounded-lg border border-gray-200 px-4 py-3 text-left focus:outline-none enabled:cursor-pointer enabled:hover:border-emerald-400 enabled:hover:ring-1 enabled:hover:ring-emerald-200 focus-visible:ring-1 focus-visible:ring-emerald-400', TAP_MD)}
          aria-label="Show all deployments in this window"
        >
          <div className="text-xs text-gray-500">Total deployments</div>
          <div className="text-2xl font-semibold tabular-nums">{stats.total}</div>
        </button>
        <button
          type="button"
          onClick={() => setSelection({ kind: 'distinct' })}
          disabled={distinctGuards === 0}
          className={cn('rounded-lg border border-gray-200 px-4 py-3 text-left focus:outline-none enabled:cursor-pointer enabled:hover:border-emerald-400 enabled:hover:ring-1 enabled:hover:ring-emerald-200 focus-visible:ring-1 focus-visible:ring-emerald-400', TAP_MD)}
          aria-label="Show distinct guards deployed in this window"
        >
          <div className="text-xs text-gray-500">Distinct guards</div>
          <div className="text-2xl font-semibold tabular-nums">{distinctGuards}</div>
        </button>
      </div>

      {stats.total === 0 ? (
        <div className="flex h-64 items-center justify-center text-sm text-gray-500">No deployments in this window.</div>
      ) : (
        <DeploymentReportChart
          data={chartData}
          onBarClick={(key) => {
            if ((categoryTotals[key] ?? 0) > 0) {
              setSelection({ kind: 'category', category: key as DeploymentCategory })
            }
          }}
        />
      )}

      {stats.total > 0 && (
        <div className="space-y-1">
          <div className="text-xs font-medium text-gray-500">Deployments per day</div>
          {trend.length <= MAX_TREND_DAYS ? (
            <DeploymentTrendChart data={trend} onDayClick={(date) => setSelection({ kind: 'day', date })} />
          ) : (
            <div className="text-xs text-gray-400">Date window too wide for the daily trend — narrow it to three years or less.</div>
          )}
        </div>
      )}

      <table className="w-full text-sm">
        <thead>
          <tr className="border-b text-left text-xs text-gray-500">
            <th className="py-1">Category</th>
            <th>Origin</th>
            <th className="text-right">Distinct</th>
            <th className="text-right">Total</th>
          </tr>
        </thead>
        <tbody>
          {csvRows.length === 0 ? (
            <tr><td colSpan={4} className="py-3 text-center text-gray-400">No rows.</td></tr>
          ) : csvRows.map((r, i) => (
            <tr
              key={i}
              role="button"
              tabIndex={0}
              onClick={() => selectRow(r)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  selectRow(r)
                }
              }}
              className={cn('cursor-pointer border-b border-gray-100 hover:bg-emerald-50/50 focus:outline-none focus-visible:ring-1 focus-visible:ring-emerald-400', TAP_ROW_MD)}
            >
              <td className="py-1">{r.category}</td>
              <td>{r.origin}</td>
              <td className="text-right tabular-nums">{r.distinct}</td>
              <td className="text-right tabular-nums">{r.total}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <DeploymentDrilldownSheet
        selection={selection}
        onClose={() => setSelection(null)}
        from={from}
        to={to}
        det={det}
        detName={dName}
        rows={rows}
        truncated={truncated}
      />
    </div>
  )
}
