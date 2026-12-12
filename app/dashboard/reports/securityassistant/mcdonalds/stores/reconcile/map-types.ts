import type { CoverageTone } from '@/lib/mcdo-stores/coverage'

export type MapPoint = {
  id: string; name: string; latitude: number; longitude: number
  statusLabel: string; guards: string; tone: CoverageTone; note: string | null
}

// Pin colour = posting / on-shift EVIDENCE (not a staffing verdict): red nobody posted, amber posted but nobody on shift now,
// green somebody on shift now, grey figures unavailable.
// Kept apart from ReconcileMap so the legend can import it without pulling Leaflet into the main bundle.
export const TONE_COLORS: Record<CoverageTone, string> = { none: '#dc2626', posted_idle: '#d97706', on_shift: '#16a34a', unknown: '#9ca3af' }
