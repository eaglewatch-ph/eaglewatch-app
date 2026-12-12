'use client'

import dynamic from 'next/dynamic'
import { TONE_COLORS, type MapPoint } from './map-types'
import type { CoverageTone } from '@/lib/mcdo-stores/coverage'

// Lazy map - Leaflet is client-only and heavy, so it loads only when the panel opens.
const ReconcileMap = dynamic(() => import('./ReconcileMap'), { ssr: false, loading: () => <p className="p-3 text-sm text-gray-400">Loading map…</p> })

const LEGEND: { tone: CoverageTone; label: string }[] = [
  { tone: 'none', label: 'No guard posted' },
  { tone: 'posted_idle', label: 'Guards posted, nobody on shift now' },
  { tone: 'on_shift', label: 'Somebody on shift now' },
  { tone: 'unknown', label: 'Guard figures unavailable' },
]

export default function ReconcileMapPanel({ points }: { points: MapPoint[] }) {
  return (
    <div className="mb-4">
      <div className="h-80 overflow-hidden rounded-lg border border-gray-200">
        <ReconcileMap key={`${points.length}:${points[0]?.id ?? ''}`} points={points} />
      </div>
      <ul className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-gray-600" aria-label="Map legend">
        {LEGEND.map((l) => (
          <li key={l.tone} className="flex items-center gap-1.5">
            <span aria-hidden className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: TONE_COLORS[l.tone] }} />
            {l.label}
          </li>
        ))}
        <li className="text-gray-500">Colours show posting / on-shift evidence, not a staffing verdict.</li>
        <li className="text-gray-400">{points.length} pin{points.length === 1 ? '' : 's'} (sites with coordinates in the current list)</li>
      </ul>
    </div>
  )
}
