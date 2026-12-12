'use client'
import { HEAT_METRICS, metricRequiresRange, type HeatMetricDef, type HeatMetricKey } from '@/lib/map-lenses/heat'
import type { DisplayMode } from './heat-storage'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

export function HeatControls({
  displayMode, onDisplayMode, metric, onMetric, accessibleMetrics,
  range, onRange, asOf,
}: {
  displayMode: DisplayMode
  onDisplayMode: (m: DisplayMode) => void
  metric: HeatMetricKey
  onMetric: (k: HeatMetricKey) => void
  accessibleMetrics: HeatMetricDef[]
  range: { start: string; end: string }
  onRange: (start: string, end: string) => void
  asOf: string | null
}) {
  const showRange = displayMode === 'heat' && metricRequiresRange(metric)
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <div className="inline-flex rounded-md border border-gray-300 overflow-hidden" role="tablist" aria-label="Map display mode">
        {(['pins', 'heat'] as DisplayMode[]).map((m) => (
          <button key={m} type="button" role="tab" aria-selected={displayMode === m}
            onClick={() => onDisplayMode(m)}
            className={cn(TAP_MD, `inline-flex items-center px-2.5 py-1 font-medium ${displayMode === m ? 'bg-blue-600 text-white' : 'bg-white text-gray-700 hover:bg-gray-50'}`)}>
            {m === 'pins' ? 'Pins' : 'Heat'}
          </button>
        ))}
      </div>
      {displayMode === 'heat' && (
        <>
          <label className="inline-flex items-center gap-1">
            <span className="text-gray-500">Metric</span>
            <select value={metric} onChange={(e) => onMetric(e.target.value as HeatMetricKey)}
              className={cn(TAP_SELECT_MD, 'rounded-md border border-gray-300 px-2 py-1')}>
              {accessibleMetrics.map((m) => <option key={m.key} value={m.key}>{m.label}</option>)}
            </select>
          </label>
          {showRange && (
            <span className="inline-flex items-center gap-1">
              <input type="date" value={range.start} max={range.end}
                onChange={(e) => onRange(e.target.value, range.end)}
                className={cn(TAP_MD, 'rounded-md border border-gray-300 px-2 py-1')} aria-label="Heat range start" />
              <span className="text-gray-400">→</span>
              <input type="date" value={range.end} min={range.start}
                onChange={(e) => onRange(range.start, e.target.value)}
                className={cn(TAP_MD, 'rounded-md border border-gray-300 px-2 py-1')} aria-label="Heat range end" />
            </span>
          )}
          {!showRange && asOf && (
            <span className="text-gray-400">as of <PhtDateTime value={new Date(asOf)} preset="monthDay" /></span>
          )}
        </>
      )}
    </div>
  )
}
