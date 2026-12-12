// app/dashboard/admin/clients/detachments/map/trouble-lens.tsx
'use client'
// Leaflet runtime for the ops-map Trouble lens (PR9b fold i).
// Exports: troubleMarkerIcon, troubleClusterIcon, TroubleLegend,
//          TroubleViewContext, useTroubleView, TroubleSitePopupBody.
import L from 'leaflet'
import Link from 'next/link'
import { createContext, useContext } from 'react'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import {
  TROUBLE_CATEGORIES,
  CATEGORY_LABELS,
  CATEGORY_COLORS,
  type TroubleCategory,
  type TroubleSite,
} from '@/lib/trouble/types'
import type { LensPin } from '@/lib/map-lenses/types'

// ── icon cache ──────────────────────────────────────────────────────────────

const ICON_CACHE = new Map<string, L.DivIcon>()

// ── per-category deep-link targets (ported from TroublePanel.tsx SECTION_HREF) ─

const CATEGORY_HREF: Record<TroubleCategory, string> = {
  critical: '/dashboard/admin/discipline-cases',
  biometric: '/dashboard/admin/manhour/biometrics',
  discipline: '/dashboard/admin/discipline-cases',
  awol_unverified: '/dashboard/admin/deployment/awol-notices',
  awol: '/dashboard/admin/deployment/awol-notices',
  awol_notice_sent: '/dashboard/admin/deployment/awol-notices',
}

// ── troubleMarkerIcon ────────────────────────────────────────────────────────

/**
 * Circular bubble divIcon for a trouble site. Reads `pin.bubble` for radius,
 * fill color, and rawTotal; falls back to radius=8 / grey when absent.
 */
export function troubleMarkerIcon(pin: LensPin, mobile: boolean): L.DivIcon {
  const bubble = pin.bubble
  const baseRadius = bubble?.radius ?? 8
  const color = bubble?.color ?? '#94a3b8'
  const rawTotal = bubble?.rawTotal ?? 0

  // Mobile tap-target: ~1.4× the radius, clamped to at least 14 (diameter≥28).
  const radius = mobile ? Math.max(14, Math.round(baseRadius * 1.4)) : baseRadius
  const diameter = radius * 2

  const key = `${baseRadius}|${color}|${rawTotal}|${mobile ? 1 : 0}`
  const cached = ICON_CACHE.get(key)
  if (cached) return cached

  // Show the rawTotal count only when the bubble is large enough to fit it.
  const showCount = diameter >= 22 && rawTotal > 0
  const countHtml = showCount
    ? `<text x="${radius}" y="${radius + 4}" text-anchor="middle" font-size="11" font-weight="700" fill="#fff" font-family="sans-serif" style="font-variant-numeric:tabular-nums">${rawTotal}</text>`
    : ''

  const svgHtml = `<svg width="${diameter}" height="${diameter}" viewBox="0 0 ${diameter} ${diameter}" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><circle cx="${radius}" cy="${radius}" r="${radius - 1.5}" fill="${color}" fill-opacity="0.82" stroke="#fff" stroke-width="1.5"/>${countHtml}</svg>`

  const icon = L.divIcon({
    className: '',
    html: `<span style="display:block;width:${diameter}px;height:${diameter}px">${svgHtml}</span>`,
    iconSize: [diameter, diameter],
    iconAnchor: [radius, radius],
    popupAnchor: [0, -(radius + 4)],
  })
  ICON_CACHE.set(key, icon)
  return icon
}

// ── troubleClusterIcon ───────────────────────────────────────────────────────

/**
 * Trivial fallback cluster icon. Trouble bubbles are rendered outside
 * <MarkerClusterGroup> (bubbleMode=true), so this is never actually invoked —
 * it exists solely to satisfy the MapLensRuntime.clusterIcon type contract.
 */
export function troubleClusterIcon(children: LensPin[], _mobile: boolean): L.DivIcon {
  const count = children.length
  const size = 32
  return L.divIcon({
    className: '',
    html: `<span style="display:flex;align-items:center;justify-content:center;width:${size}px;height:${size}px;border-radius:50%;background:#94a3b8;border:2px solid #fff;color:#fff;font-size:11px;font-weight:700;font-family:sans-serif">${count}</span>`,
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
  })
}

// ── TroubleLegend ────────────────────────────────────────────────────────────

export function TroubleLegend({ className }: { className?: string }) {
  return (
    <div className={`rounded-md bg-white/95 border border-gray-200 shadow px-3 py-2 text-xs ${className ?? ''}`}>
      <div className="font-semibold text-gray-700 mb-1">Trouble</div>
      <ul className="space-y-1">
        {TROUBLE_CATEGORIES.map((cat) => (
          <li key={cat} className="flex items-center gap-2">
            <span
              aria-hidden="true"
              className="inline-block h-3 w-3 rounded-full shrink-0"
              style={{ backgroundColor: CATEGORY_COLORS[cat] }}
            />
            <span className="text-gray-600">{CATEGORY_LABELS[cat]}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

// ── TroubleViewContext ───────────────────────────────────────────────────────

export type TroubleViewState = {
  /** Index of TroubleSite by detachmentId, for popup body resolution. */
  siteById: Map<string, TroubleSite>
}

const DEFAULT_TROUBLE_STATE: TroubleViewState = {
  siteById: new Map(),
}

export const TroubleViewContext = createContext<TroubleViewState>(DEFAULT_TROUBLE_STATE)
export const useTroubleView = () => useContext(TroubleViewContext)

// ── TroubleSitePopupBody ─────────────────────────────────────────────────────

/**
 * Popup body rendered inside the Leaflet popup portal / MapBottomSheet for a
 * trouble lens pin. Reads the full TroubleSite from context by pin.id
 * (= detachmentId). Shows per-category rows (count>0 only) linked to their
 * source pages, filtered by detachmentId where supported.
 */
export function TroubleSitePopupBody({ pin }: { pin: LensPin }) {
  const { siteById } = useTroubleView()
  const site = siteById.get(pin.id)

  if (!site) {
    // Fallback: show just the site name while context is loading or absent.
    return (
      <div className="min-w-44 px-2 py-1.5 text-xs text-gray-700">
        <div className="font-semibold mb-1">{pin.name}</div>
        <span className="text-gray-400 italic">No trouble data</span>
      </div>
    )
  }

  const activeCategories = TROUBLE_CATEGORIES.filter((c) => site.byCategory[c] > 0)

  return (
    <div className="min-w-44 px-2 py-1.5 text-xs text-gray-700">
      <div className="font-semibold mb-1.5">{site.name}</div>
      {activeCategories.length === 0 ? (
        <span className="text-gray-400 italic">No active trouble</span>
      ) : (
        <ul className="space-y-0.5">
          {activeCategories.map((cat) => (
            <li key={cat}>
              <Link
                href={`${CATEGORY_HREF[cat]}?detachmentId=${site.detachmentId}`}
                className={cn(TAP_MD, 'flex items-center justify-between gap-3 py-0.5 hover:opacity-80')}
              >
                <span className="flex items-center gap-1.5">
                  <span
                    aria-hidden="true"
                    className="inline-block h-2 w-2 rounded-full shrink-0"
                    style={{ background: CATEGORY_COLORS[cat] }}
                  />
                  {CATEGORY_LABELS[cat]}
                </span>
                <span className="tabular-nums text-gray-500 shrink-0">{site.byCategory[cat]}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-1.5 border-t border-gray-100 pt-1">
        <Link
          href={`/dashboard/admin/clients/detachments?view=map&lens=workforce&focus=${site.detachmentId}`}
          className={cn(TAP_MD, 'flex items-center text-[11px] text-blue-600 hover:underline')}
        >
          Open site roster →
        </Link>
      </div>
    </div>
  )
}
