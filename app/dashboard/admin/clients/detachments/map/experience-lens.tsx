// app/dashboard/admin/clients/detachments/map/experience-lens.tsx
'use client'
import L from 'leaflet'
import { BANDS, BAND_COLORS, BAND_LABELS } from '@/lib/experience/constants'
import { segmentsToArcs, dominantSegment } from '@/lib/map-lenses/donut'
import type { LensPin } from '@/lib/map-lenses/types'

// Shared labels, except `unknown` — at site level it means "no crew posted",
// not "guard with unknown start data".
const BAND_LABEL: Record<string, string> = { ...BAND_LABELS, unknown: 'No crew' }

const ICON_CACHE = new Map<string, L.DivIcon>()

// Single-site pin: shape by det type (mirrors coverage/workforce), fill = the
// site's crew-average-experience band color (already computed server-side in
// experience-actions.ts — no dominant-segment recompute needed, unlike workforce).
export function experienceMarkerIcon(pin: LensPin, mobile = false): L.DivIcon {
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

// Cluster: donut arcs = summed crew-weighted band mix across the cluster's sites
// (each child pin's composition is a single band segment weighted by its crew
// size, so the ring reads as "share of guards in this cluster by experience band"
// — same mechanism workforce uses for its bucket mix). Centre count = site count.
export function experienceClusterIcon(children: LensPin[], mobile = false): L.DivIcon {
  const summed = new Map<string, { color: string; count: number }>()
  let total = 0
  for (const c of children) {
    for (const s of c.composition) {
      if (s.key === 'unknown' && s.count === 0) continue // skip no-crew placeholder segments
      const cur = summed.get(s.key) ?? { color: s.color, count: 0 }
      cur.count += s.count
      summed.set(s.key, cur)
      total += s.count
    }
  }
  const comp = BANDS.filter((b) => summed.has(b)).map((b) => ({ key: b, color: BAND_COLORS[b], count: summed.get(b)!.count }))
  const dom = dominantSegment(comp)
  const size = mobile ? (total >= 50 ? 58 : total >= 10 ? 50 : 44) : (total >= 50 ? 52 : total >= 10 ? 44 : 38)
  const r = 16, C = 2 * Math.PI * r
  const arcs = segmentsToArcs(comp, C)
  const ring = arcs.map((a) => `<circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="${a.color}" stroke-width="7" stroke-dasharray="${a.len} ${C - a.len}" stroke-dashoffset="${a.offset}" transform="rotate(-90 ${size / 2} ${size / 2})"/>`).join('')
  const childCount = children.length
  const domPrefix = dom && total > 0 ? `Mostly ${BAND_LABEL[dom.key] ?? dom.key} · ` : ''
  const ringColor = total > 0 ? '#e2e8f0' : BAND_COLORS.unknown
  const html = `<div title="${domPrefix}${childCount} sites" style="position:relative"><svg width="${size}" height="${size}"><circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="${ringColor}" stroke-width="7"/>${ring}<circle cx="${size / 2}" cy="${size / 2}" r="${r - 4}" fill="#f8fafc"/><text x="${size / 2}" y="${size / 2 + 4}" text-anchor="middle" font-size="13" font-weight="700" fill="#0f172a" font-family="sans-serif">${childCount}</text></svg></div>`
  return L.divIcon({ html, className: '', iconSize: [size, size] })
}

export function ExperienceLegend({ className }: { className?: string }) {
  return (
    <div className={`rounded-md bg-white/95 border border-gray-200 shadow px-3 py-2 text-xs ${className ?? ''}`}>
      <div className="font-semibold text-gray-700 mb-1">Experience</div>
      <ul className="space-y-1">
        {BANDS.map((b) => (
          <li key={b} className="flex items-center gap-2">
            <span aria-hidden="true" style={{ color: BAND_COLORS[b] }}>●</span>
            <span className="text-gray-600">{BAND_LABEL[b] ?? b}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}
