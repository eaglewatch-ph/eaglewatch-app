// app/dashboard/admin/clients/detachments/map/coverage-lens.tsx
'use client'
// Coverage-lens icon builders + LensPin producer. Moved VERBATIM out of
// DetachmentMap.tsx (icon cache + marker/cluster builders) so the map shell is
// lens-agnostic. coverageClusterIcon reads each child LensPin's `status`
// (type → donut arcs) + `healthKey` (centre tint + red badge) directly — no
// fake-marker adapter (plan Final-review correction #5). Output is byte-identical
// to the previous DetachmentMap renderer.
import L from 'leaflet'
import {
  toPinRecord, lensCoverage, popupFacts, markerShapeForStatus, clusterDonutArcs, clusterHealthSummary,
  HEALTH_TINT,
  type MapRow,
} from './pin-record'
import type { LensPin, DonutSegment } from '@/lib/map-lenses/types'
import { DRIFT_BADGE_HTML } from './drift-badge'

// Hollow amber ring at bottom-right — marks pins with missing data fields.
// Positioned bottom-right so it composes with the drift badge at top-left.
const GAP_RING_HTML =
  '<span aria-label="Data gap" style="position:absolute;right:-3px;bottom:-3px;width:9px;height:9px;border-radius:9999px;border:2px solid #d97706;background:transparent;box-sizing:border-box"></span>'

// Module-level divIcon cache — only ~32 distinct variants exist (shape ×
// health × approximate × mobile; color is derived from health). Without this,
// every remount of the cluster group (coverage refresh, density change)
// re-templates one SVG divIcon per pin (~600 allocations). DivIcons are
// immutable descriptors — safe to share across markers and remounts.
const ICON_CACHE = new Map<string, L.DivIcon>()

export function coverageMarkerIcon(status: string, color: string, approximate: boolean, health: string, mobile = false, dots = false, drift = false, hasDataGap = false): L.DivIcon {
  const key = `${status}|${color}|${approximate ? 1 : 0}|${health}|${mobile ? 1 : 0}|${dots ? 'd' : ''}|${drift ? 'dr' : ''}|${hasDataGap ? 'g' : ''}`
  let icon = ICON_CACHE.get(key)
  if (!icon) {
    icon = dots
      ? buildDotIcon(color, approximate, drift, hasDataGap, status, health, mobile)
      : buildMarkerIcon(status, color, approximate, health, mobile, drift, hasDataGap)
    ICON_CACHE.set(key, icon)
  }
  return icon
}

// 10px health dot (Map PR8 §4.5). Hollow ring when approximate (mirrors teardrop).
// Drift gets the same amber ⚠ corner badge as the teardrop marker so drift stays
// visible when density collapses pins to dots (PR G).
//
// Carries the same `data-pin-type` / `data-pin-health` contract as the teardrop:
// dot mode is purely a zoom-driven presentation change, so a pin's identity and
// coverage-health shouldn't disappear with it (the dot is already COLOURED by
// health — the attributes just make that legible to tests and assistive tech).
//
// Like the teardrop, pads a 44x44 transparent hit box on mobile: dot mode is
// what a phone gets at DEFAULT zoom, so without it every pin is a 14px tap
// target, well under the P2b 44px minimum.
//
// This depends on MapLegend being `pointer-events-none`. A 44px box necessarily
// reaches further into the map's absolutely positioned chrome, and while the
// legend still swallowed clicks this change made pins near it entirely
// unclickable — strictly worse than a small target. Fixed at the source (a
// decorative overlay shouldn't intercept), not worked around here.
function buildDotIcon(
  color: string,
  approximate: boolean,
  drift = false,
  hasDataGap = false,
  status = '',
  health = '',
  mobile = false,
): L.DivIcon {
  const fill = approximate ? '#ffffff' : color
  const stroke = approximate ? color : '#ffffff'
  const svg = `<svg width="14" height="14" viewBox="0 0 14 14"><circle cx="7" cy="7" r="5" fill="${fill}" stroke="${stroke}" stroke-width="2"/></svg>`
  const driftHtml = drift ? DRIFT_BADGE_HTML : ''
  const gapHtml = hasDataGap ? GAP_RING_HTML : ''
  const attrs = `data-pin-type="${status}" data-pin-health="${health}"`

  if (mobile) {
    // Dot centred in the box so the visual centre still lands on the coordinate
    // (iconAnchor = box centre).
    const boxSize = 44
    const offset = Math.round((boxSize - 14) / 2)
    return L.divIcon({
      className: '',
      iconSize: [boxSize, boxSize],
      iconAnchor: [boxSize / 2, boxSize / 2],
      popupAnchor: [0, -boxSize / 2],
      html: `<span ${attrs} style="display:block;position:relative;width:${boxSize}px;height:${boxSize}px"><span style="position:absolute;left:${offset}px;top:${offset}px">${svg}</span>${driftHtml}${gapHtml}</span>`,
    })
  }

  return L.divIcon({ className: '', iconSize: [14, 14], iconAnchor: [7, 7], popupAnchor: [0, -7], html: `<span ${attrs} style="position:relative;display:inline-block">${svg}${driftHtml}${gapHtml}</span>` })
}


function buildMarkerIcon(status: string, color: string, approximate: boolean, health: string, mobile = false, drift = false, hasDataGap = false): L.DivIcon {
  const shape = markerShapeForStatus(status)
  const fill = approximate ? '#ffffff' : color
  const stroke = approximate ? color : '#ffffff'
  const dash = approximate ? 'stroke-dasharray="3 2"' : ''
  const inner = approximate ? color : '#fff'
  const svg =
    shape === 'diamond'
      ? `<svg width="30" height="34" viewBox="0 0 30 34" style="filter:drop-shadow(0 2px 2px rgba(0,0,0,.35))"><path d="M15 1 L27 13 L15 31 L3 13 Z" fill="${fill}" stroke="${stroke}" stroke-width="2" ${dash}/><circle cx="15" cy="13" r="4" fill="${inner}"/></svg>`
      : `<svg width="26" height="34" viewBox="0 0 26 34" style="filter:drop-shadow(0 2px 2px rgba(0,0,0,.35))"><path d="M13 0C6 0 0 5.5 0 12.6 0 22 13 34 13 34s13-12 13-21.4C26 5.5 20 0 13 0z" fill="${fill}" stroke="${stroke}" stroke-width="2" ${dash}/><circle cx="13" cy="12.5" r="4.5" fill="${inner}"/></svg>`
  const glyphW = shape === 'diamond' ? 30 : 26
  const tipY = shape === 'diamond' ? 31 : 34 // y of the visual point within the SVG

  const driftHtml = drift ? DRIFT_BADGE_HTML : ''
  const gapHtml = hasDataGap ? GAP_RING_HTML : ''

  if (mobile) {
    // 44x44 transparent hit box; SVG top-aligned & horizontally centred so the
    // visual tip still lands on the coordinate. iconAnchor = (centreX, tipY).
    const boxSize = 44
    const left = Math.round((boxSize - glyphW) / 2)
    return L.divIcon({
      className: '',
      iconSize: [boxSize, boxSize],
      iconAnchor: [boxSize / 2, tipY],
      html: `<span data-pin-type="${status}" data-pin-health="${health}" style="display:block;position:relative;width:${boxSize}px;height:${boxSize}px"><span style="position:absolute;left:${left}px;top:0">${svg}</span>${driftHtml}${gapHtml}</span>`,
    })
  }

  if (shape === 'diamond') {
    return L.divIcon({ className: '', iconSize: [30, 34], iconAnchor: [15, 31], popupAnchor: [0, -30],
      html: `<span data-pin-type="${status}" data-pin-health="${health}" style="position:relative;display:inline-block">${svg}${driftHtml}${gapHtml}</span>` })
  }
  return L.divIcon({ className: '', iconSize: [26, 34], iconAnchor: [13, 34], popupAnchor: [0, -32],
    html: `<span data-pin-type="${status}" data-pin-health="${health}" style="position:relative;display:inline-block">${svg}${driftHtml}${gapHtml}</span>` })
}

export function coverageClusterIcon(children: LensPin[], mobile = false): L.DivIcon {
  const counts = { operational: 0, single_post: 0 }
  const healths: (string | null | undefined)[] = []
  let driftCount = 0
  for (const p of children) {
    // type → donut arcs; health → centre tint + badge. Both ride on the LensPin
    // (status = det type, healthKey = coverage health) — the generic shell hands
    // us the full child pins, so no marker-options round-trip is needed.
    const t = p.status
    if (t === 'operational') counts.operational++
    else if (t === 'single_post') counts.single_post++
    healths.push(p.healthKey)
    if (p.drift) driftCount++
  }
  const total = children.length
  const { worst, redCount, amberCount } = clusterHealthSummary(healths)
  const size = mobile
    ? (total >= 50 ? 58 : total >= 10 ? 50 : 44)
    : (total >= 50 ? 52 : total >= 10 ? 44 : 38)
  const r = 16, C = 2 * Math.PI * r
  const arcs = clusterDonutArcs(counts, C)
  const ring = arcs.map(a =>
    `<circle cx="${size/2}" cy="${size/2}" r="${r}" fill="none" stroke="${a.color}" stroke-width="7" stroke-dasharray="${a.len} ${C - a.len}" stroke-dashoffset="${a.offset}" transform="rotate(-90 ${size/2} ${size/2})"/>`).join('')

  // Tooltip: health breakdown first (spec exact format, omitting zero clauses),
  // then the type breakdown on a second line so neither signal is lost. Hover-only
  // `title` — won't show on mobile; acceptable (tap zooms to the coloured pins).
  const healthLine =
    redCount === 0 && amberCount === 0
      ? `${total} sites · fully covered`
      : [`${total} sites`,
         ...(redCount > 0 ? [`${redCount} critically short`] : []),
         ...(amberCount > 0 ? [`${amberCount} short`] : [])].join(' · ')
  const typeLine = `${counts.operational} operational · ${counts.single_post} single-post`
  const title = `${healthLine}\n${typeLine}`

  // Corner badge (top-right) = # critically-short (red) children, only when ≥ 1.
  // Worst-case tint alone saturates in dense clusters (~96% contain a red), so the
  // count restores ranking. Absolutely positioned at the donut's top-right, white bold on #dc2626.
  const badgeSize = mobile ? 20 : 18
  const badgeFont = mobile ? 12 : 11
  const badge = redCount > 0
    ? `<span style="position:absolute;top:-3px;right:-3px;min-width:${badgeSize}px;height:${badgeSize}px;padding:0 4px;box-sizing:border-box;border-radius:9999px;background:#dc2626;border:2px solid #fff;color:#fff;font-size:${badgeFont}px;font-weight:700;line-height:1;display:flex;align-items:center;justify-content:center;font-family:sans-serif">${redCount}</span>`
    : ''

  // Drift badge (top-left) = # drifting children, only when ≥ 1. Amber on white.
  // Mirrors the red badge placement but positioned top-left so both coexist.
  const driftBadge = driftCount > 0
    ? `<span style="position:absolute;top:-3px;left:-3px;min-width:${badgeSize}px;height:${badgeSize}px;padding:0 4px;box-sizing:border-box;border-radius:9999px;background:#d97706;border:2px solid #fff;color:#fff;font-size:${badgeFont}px;font-weight:700;line-height:1;display:flex;align-items:center;justify-content:center;font-family:sans-serif">${driftCount}</span>`
    : ''

  const driftTitle = driftCount > 0 ? `\n${driftCount} drifting (window ≠ IDOF)` : ''
  const html = `<div title="${title}${driftTitle}" style="position:relative"><svg width="${size}" height="${size}">
    <circle cx="${size/2}" cy="${size/2}" r="${r}" fill="none" stroke="#e2e8f0" stroke-width="7"/>${ring}
    <circle cx="${size/2}" cy="${size/2}" r="${r-4}" fill="${HEALTH_TINT[worst]}"/>
    <text x="${size/2}" y="${size/2+4}" text-anchor="middle" font-size="13" font-weight="700" fill="#0f172a" font-family="sans-serif">${total}</text>
  </svg>${badge}${driftBadge}</div>`
  return L.divIcon({ html, className: '', iconSize: [size, size] })
}

// ── coverage as a LensPin producer ────────────────────────────────────────
// Detachment TYPE colours (emerald = operational, indigo = single-post) — the
// donut arc colour per type. Pin FILL stays coverage-health (rec.color); the
// composition key carries the TYPE so coverageClusterIcon can split arcs by type
// while healthKey drives the centre tint. The generic path ignores healthKey.
const TYPE_COLOR: Record<string, string> = { operational: '#10b981', single_post: '#6366f1' }

export function coverageRowToPin(r: MapRow): LensPin | null {
  const rec = toPinRecord(r)
  if (!rec) return null
  const f = popupFacts(rec)
  const composition: DonutSegment[] = [
    { key: rec.status, color: TYPE_COLOR[rec.status] ?? '#64748b', count: 1 },
  ]
  return {
    id: rec.id, name: rec.name, lat: rec.lat, lng: rec.lng,
    shape: markerShapeForStatus(rec.status), status: rec.status,
    approximate: rec.approximate, precision: rec.precision, source: rec.source,
    fillColor: rec.color, composition, badge: null, faded: false,
    healthKey: rec.health,
    coverage: lensCoverage(rec),
    dcEmployeeId: r.dc_employee_id, dcName: rec.dcName,
    driftReconciledAt: r.drift_reconciled_at ?? null,
    popup: { title: f.title, subtitle: f.subtitle, rows: f.rows, approximate: f.approximate },
  }
}
