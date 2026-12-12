'use client'
// Top-sites panel for the ops Trouble lens. Styled to match HeatTopSites (plain
// Tailwind). Includes per-site sparklines for the trend over the full step range.
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { CATEGORY_COLORS } from '@/lib/trouble/types'
import type { TroubleSite } from '@/lib/trouble/types'

// ─── Inline sparkline (8-point polyline from the showcase TroublePanel) ─────
function Sparkline({ series, color }: { series: number[]; color: string }) {
  if (series.length < 2) return null
  const max = Math.max(1, ...series)
  const W = 48
  const H = 16
  const pts = series.map((v, i) => {
    const x = (i / (series.length - 1)) * W
    const y = H - (v / max) * (H - 2) - 1
    return `${x.toFixed(1)},${y.toFixed(1)}`
  })
  return (
    <svg
      width={W}
      height={H}
      viewBox={`0 0 ${W} ${H}`}
      aria-hidden="true"
      className="shrink-0"
    >
      <polyline
        points={pts.join(' ')}
        fill="none"
        stroke={color}
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

export function TroubleTopSites({
  sites, trends, onPick,
}: {
  /** Top-N sites sorted by weighted total (pass troubleTop from parent). */
  sites: TroubleSite[]
  /** Per-detachment step-series (raw count per step). Key = detachmentId. */
  trends: Map<string, number[]>
  /** Flies the map to this site and opens its bubble popup. */
  onPick: (site: TroubleSite) => void
}) {
  if (sites.length === 0) {
    return <p className="text-xs text-gray-400">No trouble in this window.</p>
  }

  return (
    <div className="rounded-md border border-gray-200 bg-white">
      <div className="px-3 py-1.5 border-b border-gray-100">
        <span className="text-xs font-medium text-gray-700">Top trouble sites</span>
      </div>
      <ol className="max-h-48 overflow-auto divide-y divide-gray-50">
        {sites.map((s, i) => {
          const series = trends.get(s.detachmentId) ?? []
          return (
            <li key={s.detachmentId} className="flex items-center justify-between gap-2 px-3 py-1.5 text-xs">
              <button
                type="button"
                onClick={() => onPick(s)}
                className={cn(TAP_MD, 'min-w-0 text-left hover:underline flex items-center')}
              >
                <span className="text-gray-400 mr-1">{i + 1}.</span>
                <span className="font-medium text-gray-800">{s.name}</span>
              </button>
              <span className="flex items-center gap-2 shrink-0">
                <Sparkline series={series} color={CATEGORY_COLORS[s.dominant]} />
                <span className="tabular-nums font-semibold text-gray-900">{s.rawTotal}</span>
              </span>
            </li>
          )
        })}
      </ol>
    </div>
  )
}
