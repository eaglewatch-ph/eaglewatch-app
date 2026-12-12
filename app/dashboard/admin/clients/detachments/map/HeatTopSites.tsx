'use client'
import type { TopSite } from '@/lib/map-lenses/heat'
import type { HeatMetricKey } from '@/lib/map-lenses/heat'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

// Deep-link target per metric for a hot site (Map PR8 §8). `range` is only
// used by metrics whose target page filters by a date window (ci-stats Task
// 16) — every other metric ignores it.
function deepLink(metric: HeatMetricKey, id: string, range?: { start: string; end: string }): string | null {
  switch (metric) {
    case 'discipline': return `/dashboard/admin/discipline-cases?detachment=${id}`
    case 'requests':   return `/dashboard/admin/deployment/guard-request?detachment=${id}`
    case 'critical_incidents': return `/dashboard/reports/securityassistant/critical-incident/stats?det=${id}${range ? `&from=${range.start}&to=${range.end}` : ''}`
    case 'coverage_gap': return `/dashboard/admin/clients/detachments/${id}`
    default: return `/dashboard/admin/clients/detachments/${id}`
  }
}

export function HeatTopSites({
  metric, label, sites, empty, onPick, onExport, exporting, range,
}: {
  metric: HeatMetricKey
  label: string
  sites: TopSite[]
  empty: boolean
  onPick: (id: string) => void           // flyTo + open drawer (parent-owned)
  onExport: () => void
  exporting: boolean
  range?: { start: string; end: string }
}) {
  if (empty) {
    return <p className="text-xs text-gray-400">No {label.toLowerCase()} to map for this filter/range.</p>
  }
  return (
    <div className="rounded-md border border-gray-200 bg-white">
      <div className="flex items-center justify-between px-3 py-1.5 border-b border-gray-100">
        <span className="text-xs font-medium text-gray-700">Top sites · {label}</span>
        <button type="button" onClick={onExport} disabled={exporting}
          className={cn(TAP_MD, 'inline-flex items-center text-xs underline text-gray-600 disabled:opacity-50')}>{exporting ? 'Exporting…' : 'CSV'}</button>
      </div>
      <ol className="max-h-48 overflow-auto divide-y divide-gray-50">
        {sites.map((s, i) => (
          <li key={s.id} className="flex items-center justify-between gap-2 px-3 py-1.5 text-xs">
            <button type="button" onClick={() => onPick(s.id)} className={cn(TAP_MD, 'inline-flex min-w-0 items-center text-left hover:underline')}>
              <span className="text-gray-400 mr-1">{i + 1}.</span>
              <span className="font-medium text-gray-800">{s.name}</span>
              {s.clientName && <span className="text-gray-400"> · {s.clientName}</span>}
            </button>
            <span className="flex items-center gap-2 tabular-nums">
              <span className="font-semibold text-gray-900">{s.value}</span>
              <a href={deepLink(metric, s.id, range) ?? '#'} className={cn(TAP_MD, 'inline-flex items-center text-blue-600 hover:underline')}>open</a>
            </span>
          </li>
        ))}
      </ol>
    </div>
  )
}
