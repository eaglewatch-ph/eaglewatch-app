'use client'
import { useEffect, useMemo } from 'react'
import { MapContainer, Marker, Popup, useMap, useMapEvents } from 'react-leaflet'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { MapPin } from 'lucide-react'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { estimateTravelMinutes } from '@/lib/geo/travel'
import { BAND_COLORS } from '@/lib/experience/constants'
import type { PlacementMapProps } from './PlacementMap.dynamic'
import { PH_MAP_OPTIONS } from '@/lib/basemap'
import BasemapTileLayer from '@/components/maps/BasemapTileLayer'

function ClickCapture({ onClick }: { onClick: (lat: number, lng: number) => void }) {
  useMapEvents({
    click: (e) => onClick(e.latlng.lat, e.latlng.lng),
    // Right-click drops the pin at the exact spot — works even over a marker.
    contextmenu: (e) => { e.originalEvent.preventDefault(); onClick(e.latlng.lat, e.latlng.lng) },
  })
  return null
}

const iconCache = new Map<string, L.DivIcon>()
function pinIcon(color: string, selected: boolean): L.DivIcon {
  const key = `${color}:${selected}`
  const cached = iconCache.get(key)
  if (cached) return cached
  const size = selected ? 30 : 22
  const icon = L.divIcon({
    className: '',
    html: `<div style="width:${size}px;height:${size}px;border-radius:50% 50% 50% 0;transform:rotate(-45deg);background:${color};border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,.4)"></div>`,
    iconSize: [size, size],
    iconAnchor: [size / 2, size],
    popupAnchor: [0, -size],
  })
  iconCache.set(key, icon)
  return icon
}

function originIcon(loading = false): L.DivIcon {
  // While a search runs, an animate-ping ring around the dropped pin makes the
  // click feel instant even though the results take a moment to come back.
  const ring = loading
    ? `<span class="animate-ping" style="position:absolute;inset:-8px;border-radius:9999px;background:rgba(37,99,235,.35)"></span>`
    : ''
  return L.divIcon({
    className: '',
    html: `<div style="position:relative;width:18px;height:18px">${ring}<div style="position:absolute;inset:0;border-radius:50%;background:#2563eb;border:3px solid #fff;box-shadow:0 0 0 4px rgba(37,99,235,.3)"></div></div>`,
    iconSize: [18, 18], iconAnchor: [9, 9], popupAnchor: [0, -10],
  })
}

function siteColor(
  s: PlacementMapProps['sites'][number],
  stage: 1 | 2,
  colorMode: 'default' | 'experience' = 'default',
  experienceBandByDet?: Record<string, string>,
): string {
  if (colorMode === 'experience') {
    const b = experienceBandByDet?.[s.detachmentId]
    return b ? BAND_COLORS[b as import('@/lib/experience/types').ExperienceBand] : BAND_COLORS.unknown
  }
  if (stage === 2 && s.screening && !s.screening.pass) return '#9ca3af'
  return s.need.need > 0 ? '#16a34a' : '#64748b'
}

function FitBounds({ pts, enabled }: { pts: [number, number][]; enabled: boolean }) {
  const map = useMap()
  useEffect(() => {
    if (!enabled || pts.length === 0) return
    if (pts.length === 1) { map.setView(pts[0], 13); return }
    map.fitBounds(L.latLngBounds(pts), { padding: [40, 40], maxZoom: 14 })
  }, [map, pts, enabled])
  return null
}

export function PlacementMap({ origin, sites, selectedId, onSelect, stage, onMapClick, loading = false, autoFit = true, colorMode = 'default', experienceBandByDet }: PlacementMapProps) {
  const pts = useMemo<[number, number][]>(() => {
    const p: [number, number][] = sites.map((s) => [s.lat, s.lng])
    if (origin) p.push([origin.lat, origin.lng])
    return p
  }, [sites, origin])
  const center: [number, number] = origin ? [origin.lat, origin.lng] : [12.8797, 121.774]

  return (
    <div className="relative h-full w-full">
      <MapContainer {...PH_MAP_OPTIONS}
        center={center}
        zoom={origin ? 12 : 6}
        className={`h-full w-full ${onMapClick ? '[&_.leaflet-grab]:!cursor-crosshair' : ''}`}
        scrollWheelZoom
      >
      <BasemapTileLayer />
      {onMapClick && <ClickCapture onClick={onMapClick} />}
      <FitBounds pts={pts} enabled={autoFit} />
      {origin && (
        <Marker position={[origin.lat, origin.lng]} icon={originIcon(loading)}>
          <Popup>{origin.label}</Popup>
        </Marker>
      )}
      {sites.map((s) => (
        <Marker
          key={s.detachmentId}
          position={[s.lat, s.lng]}
          icon={pinIcon(siteColor(s, stage, colorMode, experienceBandByDet), s.detachmentId === selectedId)}
          // A marker click always selects/opens the detachment — even in pin mode —
          // so the pins stay interactive. Empty-map clicks (ClickCapture) drop the
          // origin pin; markers don't bubble to the map click, so the two don't fight.
          // Right-click a marker drops the pin at it (the dedicated "pin over a marker").
          eventHandlers={{
            click: () => onSelect(s.detachmentId),
            contextmenu: (e) => { if (onMapClick) { e.originalEvent.preventDefault(); onMapClick(s.lat, s.lng) } },
          }}
        >
          <Popup>
            <div className="space-y-0.5 text-xs">
              <div className="font-semibold">{s.name}</div>
              {s.clientName && <div className="text-gray-500">{s.clientName}</div>}
              {s.address && <div className="text-gray-500">{s.address}</div>}
              <div>
                {s.distanceKm.toFixed(1)} km
                {(() => { const m = estimateTravelMinutes(s.distanceKm); return m != null ? ` · ~${m} min` : '' })()}
                {' · '}need {s.need.need}
              </div>
              <div className="mt-0.5 border-t pt-0.5">
                Relievers: <b>{s.need.currentRelievers ?? 0}</b> of <b>{s.need.requiredRelievers ?? 0}</b> required
                {(s.need.relieverGap ?? 0) > 0 && <span className="text-amber-700"> · {s.need.relieverGap} short</span>}
              </div>
              <div>
                Regulars: <b>{s.need.onDutyRegulars ?? 0}</b> of <b>{s.need.requiredRegulars ?? 0}</b> required
                {(s.need.regularGap ?? 0) > 0 && <span className="text-amber-700"> · {s.need.regularGap} short</span>}
              </div>
              {s.mdBdoPattern && <div>Work-Rest: <b>{s.mdBdoPattern}</b></div>}
              {s.need.mddbdo != null && <div>MDDBDO: <b>{s.need.mddbdo.toFixed(2)} days</b></div>}
              {onMapClick && (
                <button
                  type="button"
                  onClick={() => onMapClick(s.lat, s.lng)}
                  className={cn(TAP_MD, 'mt-1 flex w-full items-center justify-center gap-1 rounded bg-blue-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-blue-700')}
                >
                  <MapPin className="size-3" aria-hidden /> Drop pin here
                </button>
              )}
            </div>
          </Popup>
        </Marker>
      ))}
      </MapContainer>
      {loading && (
        <div className="pointer-events-none absolute inset-x-0 top-3 z-[1100] flex justify-center">
          <div className="flex items-center gap-2 rounded-full bg-white/95 px-3 py-1.5 text-xs font-medium text-gray-700 shadow-md ring-1 ring-black/5">
            <span className="size-3.5 animate-spin rounded-full border-2 border-gray-300 border-t-blue-600" aria-hidden />
            Finding nearby sites…
          </div>
        </div>
      )}
    </div>
  )
}
