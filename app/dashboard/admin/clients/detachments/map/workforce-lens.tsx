// app/dashboard/admin/clients/detachments/map/workforce-lens.tsx
'use client'
import L from 'leaflet'
import { BUCKET_META, WORKFORCE_BUCKETS } from '@/lib/map-lenses/buckets'
import { segmentsToArcs, dominantSegment } from '@/lib/map-lenses/donut'
import type { LensPin } from '@/lib/map-lenses/types'
import { DRIFT_BADGE_HTML } from './drift-badge'

const ICON_CACHE = new Map<string, L.DivIcon>()

// Single-site pin: shape by det type, fill by dominant bucket, optional badge
// (selected bucket count). A thin multi-segment ring shows the site's bucket mix.
export function workforceMarkerIcon(pin: LensPin, mobile = false): L.DivIcon {
  const dom = dominantSegment(pin.composition)
  const fill = dom?.color ?? '#94a3b8'
  const badge = pin.badge
  const isStale = !!(pin.staleRtb && pin.staleRtb > 0)
  const drift = !!pin.drift
  const key = `${pin.shape}|${fill}|${badge ? badge.count + badge.color : 'x'}|${mobile ? 1 : 0}|${isStale ? 'st' : ''}|${drift ? 'dr' : ''}`
  let icon = ICON_CACHE.get(key)
  if (icon) return icon
  const shape = pin.shape
  const svg = shape === 'diamond'
    ? `<svg width="30" height="34" viewBox="0 0 30 34" style="filter:drop-shadow(0 2px 2px rgba(0,0,0,.35))"><path d="M15 1 L27 13 L15 31 L3 13 Z" fill="${fill}" stroke="#fff" stroke-width="2"/><circle cx="15" cy="13" r="4" fill="#fff"/></svg>`
    : `<svg width="26" height="34" viewBox="0 0 26 34" style="filter:drop-shadow(0 2px 2px rgba(0,0,0,.35))"><path d="M13 0C6 0 0 5.5 0 12.6 0 22 13 34 13 34s13-12 13-21.4C26 5.5 20 0 13 0z" fill="${fill}" stroke="#fff" stroke-width="2"/><circle cx="13" cy="12.5" r="4.5" fill="#fff"/></svg>`
  const badgeHtml = badge
    ? `<span style="position:absolute;top:-3px;right:-3px;min-width:18px;height:18px;padding:0 4px;box-sizing:border-box;border-radius:9999px;background:${badge.color};border:2px solid #fff;color:#fff;font-size:11px;font-weight:700;line-height:1;display:flex;align-items:center;justify-content:center;font-family:sans-serif">${badge.count}</span>`
    : ''
  const driftHtml = drift ? DRIFT_BADGE_HTML : ''
  const staleRingStyle = isStale
    ? 'box-shadow:0 0 0 2px #fff, 0 0 0 4px #dc2626;border-radius:9999px;'
    : ''
  const html = `<span data-pin-shape="${shape}" style="position:relative;display:block;${staleRingStyle}">${svg}${badgeHtml}${driftHtml}</span>`
  const size: [number, number] = shape === 'diamond' ? [30, 34] : [26, 34]
  const anchor: [number, number] = shape === 'diamond' ? [15, 31] : [13, 34]
  icon = L.divIcon({ className: '', html, iconSize: mobile ? [44, 44] : size, iconAnchor: mobile ? [22, size[1]] : anchor, popupAnchor: [0, -30] })
  ICON_CACHE.set(key, icon)
  return icon
}

// Cluster: donut arcs = summed bucket composition; centre count; RTB badge.
export function workforceClusterIcon(children: LensPin[], mobile = false): L.DivIcon {
  const summed = new Map<string, { color: string; count: number }>()
  let total = 0
  let rtb = 0
  let driftCount = 0
  for (const c of children) {
    for (const s of c.composition) {
      const cur = summed.get(s.key) ?? { color: s.color, count: 0 }
      cur.count += s.count
      summed.set(s.key, cur)
      total += s.count
      if (s.key === 'rtb') rtb += s.count
    }
    if (c.drift) driftCount++
  }
  const comp = WORKFORCE_BUCKETS.filter((b) => summed.has(b as string)).map((b) => ({ key: b, color: BUCKET_META[b].color, count: summed.get(b as string)!.count }))
  const dom = dominantSegment(comp)
  const size = mobile ? (total >= 50 ? 58 : total >= 10 ? 50 : 44) : (total >= 50 ? 52 : total >= 10 ? 44 : 38)
  const r = 16, C = 2 * Math.PI * r
  const arcs = segmentsToArcs(comp, C)
  const ring = arcs.map((a) => `<circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="${a.color}" stroke-width="7" stroke-dasharray="${a.len} ${C - a.len}" stroke-dashoffset="${a.offset}" transform="rotate(-90 ${size / 2} ${size / 2})"/>`).join('')
  // RTB badge (top-right) — mirrors coverage red-count badge for RTB guards.
  const badgeSize = mobile ? 20 : 18
  const badgeFont = mobile ? 12 : 11
  const badge = rtb > 0 ? `<span style="position:absolute;top:-3px;right:-3px;min-width:${badgeSize}px;height:${badgeSize}px;padding:0 4px;box-sizing:border-box;border-radius:9999px;background:${BUCKET_META.rtb.color};border:2px solid #fff;color:#fff;font-size:${badgeFont}px;font-weight:700;line-height:1;display:flex;align-items:center;justify-content:center;font-family:sans-serif">${rtb}</span>` : ''
  // Drift badge (top-left) — amber, mirrors cluster count mechanism from coverage lens.
  const driftBadge = driftCount > 0 ? `<span style="position:absolute;top:-3px;left:-3px;min-width:${badgeSize}px;height:${badgeSize}px;padding:0 4px;box-sizing:border-box;border-radius:9999px;background:#d97706;border:2px solid #fff;color:#fff;font-size:${badgeFont}px;font-weight:700;line-height:1;display:flex;align-items:center;justify-content:center;font-family:sans-serif">${driftCount}</span>` : ''
  const childCount = children.length
  const domPrefix = dom && total > 0 ? `Mostly ${BUCKET_META[dom.key as keyof typeof BUCKET_META].short} · ` : ''
  const driftTitle = driftCount > 0 ? ` · ${driftCount} drifting` : ''
  const html = `<div title="${domPrefix}${childCount} sites · ${total} guards${rtb ? ` · ${rtb} RTB` : ''}${driftTitle}" style="position:relative"><svg width="${size}" height="${size}"><circle cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="#e2e8f0" stroke-width="7"/>${ring}<circle cx="${size / 2}" cy="${size / 2}" r="${r - 4}" fill="#f8fafc"/><text x="${size / 2}" y="${size / 2 + 4}" text-anchor="middle" font-size="13" font-weight="700" fill="#0f172a" font-family="sans-serif">${childCount}</text></svg>${badge}${driftBadge}</div>`
  return L.divIcon({ html, className: '', iconSize: [size, size] })
}

export function WorkforceLegend({ className }: { className?: string }) {
  return (
    <div className={`rounded-md bg-white/95 border border-gray-200 shadow px-3 py-2 text-xs ${className ?? ''}`}>
      <div className="font-semibold text-gray-700 mb-1">Workforce</div>
      <ul className="space-y-1">
        {WORKFORCE_BUCKETS.map((b) => (
          <li key={b} className="flex items-center gap-2">
            <span aria-hidden="true" style={{ color: BUCKET_META[b].color }}>●</span>
            <span className="text-gray-600">{BUCKET_META[b].label}</span>
          </li>
        ))}
        <li className="flex items-center gap-2">
          <span className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full text-white" style={{ backgroundColor: '#d97706', fontSize: 9, fontWeight: 700, flexShrink: 0 }} aria-hidden="true">!</span>
          <span className="text-gray-600">Drift (window ≠ IDOF)</span>
        </li>
      </ul>
    </div>
  )
}
