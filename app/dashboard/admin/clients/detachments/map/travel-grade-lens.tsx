// app/dashboard/admin/clients/detachments/map/travel-grade-lens.tsx
'use client'
import L from 'leaflet'
import { GRADE_RAMP, TRAVEL_BANDS, TRAVEL_GRADES, type TravelGrade } from '@/lib/accessibility/travel-bands'
import { segmentsToArcs, dominantSegment } from '@/lib/map-lenses/donut'
import type { LensPin } from '@/lib/map-lenses/types'

const NO_DATA_COLOR = '#94a3b8'
const GRADE_LABEL: Record<string, string> = Object.fromEntries(
  TRAVEL_BANDS.map((b) => [b.grade, `${b.grade} · ${b.label}`]),
)

const ICON_CACHE = new Map<string, L.DivIcon>()

// Single-site pin: shape by det type (mirrors experience), fill = the site's
// median-commute band color (computed server-side in travel-grade-actions.ts).
export function travelGradeMarkerIcon(pin: LensPin, mobile = false): L.DivIcon {
  const fill = pin.fillColor
  const key = `${pin.shape}|${fill}|${mobile ? 1 : 0}`
  let icon = ICON_CACHE.get(key)
  if (icon) return icon
  const shape = pin.shape
  const svg = shape === 'diamond'
    ? `<svg width="30" height="34" viewBox="0 0 30 34" style="filter:drop-shadow(0 2px 2px rgba(0,0,0,.35))"><path d="M15 1 L27 13 L15 31 L3 13 Z" fill="${fill}" stroke="#fff" stroke-width="2"/><circle cx="15" cy="13" r="4" fill="#fff"/></svg>`
    : `<svg width="26" height="34" viewBox="0 0 26 34" style="filter:drop-shadow(0 2px 2px rgba(0,0,0,.35))"><path d="M13 0C6 0 0 5.5 0 12.6 0 22 13 34 13 34s13-12 13-21.4C26 5.5 20 0 13 0z" fill="${fill}" stroke="#fff" stroke-width="2"/><circle cx="13" cy="12.5" r="4.5" fill="#fff"/></svg>`
  const html = `<span data-pin-shape="${shape}" style="position:relative;display:block">${svg}</span>`
  const size: [number, number] = shape === 'diamond' ? [30, 34] : [26, 34]
  const anchor: [number, number] = shape === 'diamond' ? [15, 31] : [13, 34]
  icon = L.divIcon({ className: '', html, iconSize: mobile ? [44, 44] : size, iconAnchor: mobile ? [22, size[1]] : anchor, popupAnchor: [0, -30] })
  ICON_CACHE.set(key, icon)
  return icon
}

// Cluster: donut arcs = summed graded-crew band mix across the cluster's sites
// (each child pin's composition is one band segment weighted by graded-guard
// count). Centre count = site count. Mirrors experienceClusterIcon.
export function travelGradeClusterIcon(children: LensPin[], mobile = false): L.DivIcon {
  const summed = new Map<string, { color: string; count: number }>()
  let total = 0
  for (const c of children) {
    for (const s of c.composition) {
      if (s.key === 'unknown' && s.count === 0) continue // skip no-data placeholder segments
      const cur = summed.get(s.key) ?? { color: s.color, count: 0 }
      cur.count += s.count
      summed.set(s.key, cur)
      total += s.count
    }
  }
  const comp = (TRAVEL_GRADES as readonly TravelGrade[])
    .filter((g) => summed.has(g))
    .map((g) => ({ key: g, color: GRADE_RAMP[g], count: summed.get(g)!.count }))
  const dom = dominantSegment(comp)
  const size = mobile ? (total >= 50 ? 58 : total >= 10 ? 50 : 44) : (total >= 50 ? 52 : total >= 10 ? 44 : 38)
  const r = 16, C = 2 * Math.PI * r
  const arcs = segmentsToArcs(comp, C)
  const ring = arcs.map((a) => `<circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="${a.color}" stroke-width="7" stroke-dasharray="${a.len} ${C - a.len}" stroke-dashoffset="${a.offset}" transform="rotate(-90 ${size / 2} ${size / 2})"/>`).join('')
  const childCount = children.length
  const domPrefix = dom && total > 0 ? `Mostly ${GRADE_LABEL[dom.key] ?? dom.key} · ` : ''
  const ringColor = total > 0 ? '#e2e8f0' : NO_DATA_COLOR
  const html = `<div title="${domPrefix}${childCount} sites" style="position:relative"><svg width="${size}" height="${size}"><circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="${ringColor}" stroke-width="7"/>${ring}<circle cx="${size / 2}" cy="${size / 2}" r="${r - 4}" fill="#f8fafc"/><text x="${size / 2}" y="${size / 2 + 4}" text-anchor="middle" font-size="13" font-weight="700" fill="#0f172a" font-family="sans-serif">${childCount}</text></svg></div>`
  return L.divIcon({ html, className: '', iconSize: [size, size] })
}

export function TravelGradeLegend({ className }: { className?: string }) {
  return (
    <div className={`rounded-md bg-white/95 border border-gray-200 shadow px-3 py-2 text-xs ${className ?? ''}`}>
      <div className="font-semibold text-gray-700 mb-1">Median commute</div>
      <ul className="space-y-1">
        {TRAVEL_BANDS.map((b) => (
          <li key={b.grade} className="flex items-center gap-2">
            <span aria-hidden="true" style={{ color: GRADE_RAMP[b.grade] }}>●</span>
            <span className="text-gray-600">{GRADE_LABEL[b.grade]}</span>
          </li>
        ))}
        <li className="flex items-center gap-2">
          <span aria-hidden="true" style={{ color: NO_DATA_COLOR }}>●</span>
          <span className="text-gray-600">No commute data</span>
        </li>
      </ul>
    </div>
  )
}
