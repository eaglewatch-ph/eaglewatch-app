// components/reports/sa-payroll/IdleHeatmap.tsx
// Hour-of-day (PHT) × SA idle-intensity heatmap for the stats dashboard.
// Pure presentational — receives precomputed 24-bin histograms (minutes).
// Sequential blue ramp (one hue, more-is-darker); zero = surface cell.

import { formatMins } from '@/lib/sa-payroll/format'

const RAMP = ['#cde2fb', '#9ec5f4', '#6da7ec', '#3987e5', '#256abf', '#184f95', '#0d366b']

export function heatColor(value: number, max: number): string | undefined {
  if (value <= 0 || max <= 0) return undefined
  const idx = Math.min(RAMP.length - 1, Math.floor((value / max) * RAMP.length))
  return RAMP[idx]
}

const HOUR_LABELS = ['12a', '', '', '3a', '', '', '6a', '', '', '9a', '', '', '12p', '', '', '3p', '', '', '6p', '', '', '9p', '', '']

/** `emptyText` overrides the no-idle message, e.g. when some SAs were left out because their hours could not be read. */
export function IdleHeatmap({ rows, emptyText = 'No idle time recorded this period.' }: { rows: Array<{ saId: string; name: string; bins: number[] }>; emptyText?: string }) {
  const max = Math.max(0, ...rows.flatMap((r) => r.bins))
  if (max === 0) {
    return <p className="text-sm text-gray-500">{emptyText}</p>
  }
  return (
    <div className="overflow-x-auto">
      <div className="min-w-[560px]">
        {rows.map((r) => (
          <div key={r.saId} className="flex items-center gap-2 mb-1">
            <div className="w-36 shrink-0 truncate text-xs text-gray-700" title={r.name}>{r.name}</div>
            <div className="grid grid-cols-24 gap-[2px] flex-1" style={{ gridTemplateColumns: 'repeat(24, minmax(0, 1fr))' }}>
              {r.bins.map((v, h) => (
                <div
                  key={h}
                  title={`${r.name} · ${String(h).padStart(2, '0')}:00 PHT — ${formatMins(v)} idle`}
                  className="h-5 rounded-[3px] border border-gray-200/60"
                  style={{ backgroundColor: heatColor(v, max) ?? '#fcfcfb' }}
                />
              ))}
            </div>
          </div>
        ))}
        {/* hour axis */}
        <div className="flex items-center gap-2 mt-1">
          <div className="w-36 shrink-0" />
          <div className="grid flex-1 gap-[2px]" style={{ gridTemplateColumns: 'repeat(24, minmax(0, 1fr))' }}>
            {HOUR_LABELS.map((l, i) => (
              <div key={i} className="text-[10px] text-gray-400 text-center">{l}</div>
            ))}
          </div>
        </div>
        {/* scale legend */}
        <div className="flex items-center gap-2 mt-3 text-[11px] text-gray-500">
          <span>0</span>
          <div className="flex gap-[2px]">
            {RAMP.map((c) => <div key={c} className="h-3 w-6 rounded-[2px]" style={{ backgroundColor: c }} />)}
          </div>
          <span>{formatMins(max)} idle / hr slot</span>
        </div>
      </div>
    </div>
  )
}
