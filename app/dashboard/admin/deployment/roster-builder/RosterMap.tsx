'use client'
import { useEffect, useMemo, useRef } from 'react'
import { MapContainer, Marker, Popup, useMap } from 'react-leaflet'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { PH_MAP_OPTIONS } from '@/lib/basemap'
import BasemapTileLayer from '@/components/maps/BasemapTileLayer'

// ---------------------------------------------------------------------------
// Leaflet default-icon fix (webpack/next strips the asset references)
// ---------------------------------------------------------------------------
// @ts-expect-error — _getIconUrl is not in @types/leaflet but exists at runtime
delete L.Icon.Default.prototype._getIconUrl
L.Icon.Default.mergeOptions({
  iconRetinaUrl: 'https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon-2x.png',
  iconUrl: 'https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon.png',
  shadowUrl: 'https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png',
})

// ---------------------------------------------------------------------------
// Icons
// ---------------------------------------------------------------------------

function targetDivIcon(): L.DivIcon {
  return L.divIcon({
    className: '',
    html: `<div style="width:24px;height:24px;border-radius:50% 50% 50% 0;transform:rotate(-45deg);background:#2563eb;border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,.4)"></div>`,
    iconSize: [24, 24],
    iconAnchor: [12, 24],
    popupAnchor: [0, -24],
  })
}

function homePinIcon(): L.DivIcon {
  return L.divIcon({
    className: '',
    html: `<div style="width:18px;height:18px;border-radius:50% 50% 50% 0;transform:rotate(-45deg);background:#16a34a;border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,.3)"></div>`,
    iconSize: [18, 18],
    iconAnchor: [9, 18],
    popupAnchor: [0, -18],
  })
}

// Singletons — icons don't change, no need to re-create per render
const TARGET_ICON = targetDivIcon()
const HOME_ICON = homePinIcon()

// ---------------------------------------------------------------------------
// Auto-fit helper
// ---------------------------------------------------------------------------

// Auto-fit ONCE (on the first non-empty set of points) so selecting/deselecting
// candidates afterwards doesn't yank the viewport the user is looking at —
// mirrors PlacementMap's initial-only autoFit.
function FitBounds({ pts }: { pts: [number, number][] }) {
  const map = useMap()
  const fittedRef = useRef(false)
  useEffect(() => {
    if (fittedRef.current || pts.length === 0) return
    fittedRef.current = true
    if (pts.length === 1) {
      map.setView(pts[0], 13)
      return
    }
    map.fitBounds(L.latLngBounds(pts), { padding: [40, 40], maxZoom: 14 })
  }, [map, pts])
  return null
}

// ---------------------------------------------------------------------------
// RosterMap props + component
// ---------------------------------------------------------------------------

export interface RosterMapProps {
  target: { lat: number; lng: number; name: string } | null
  pins: Array<{ id: string; lat: number; lng: number; label: string }>
}

const PH_CENTER: [number, number] = [12.8797, 121.774]

export function RosterMap({ target, pins }: RosterMapProps) {
  const center: [number, number] = target ? [target.lat, target.lng] : PH_CENTER

  const fitPts = useMemo<[number, number][]>(() => {
    const pts: [number, number][] = pins.map((p) => [p.lat, p.lng])
    if (target) pts.push([target.lat, target.lng])
    return pts
  }, [target, pins])

  return (
    <MapContainer {...PH_MAP_OPTIONS}
      center={center}
      zoom={target ? 12 : 6}
      className="h-full w-full"
      scrollWheelZoom
    >
      <BasemapTileLayer />

      <FitBounds pts={fitPts} />

      {target && (
        <Marker position={[target.lat, target.lng]} icon={TARGET_ICON}>
          <Popup>
            <span className="text-xs font-semibold">Target: {target.name}</span>
          </Popup>
        </Marker>
      )}

      {pins.map((p) => (
        <Marker key={p.id} position={[p.lat, p.lng]} icon={HOME_ICON}>
          <Popup>
            <span className="text-xs">{p.label}</span>
          </Popup>
        </Marker>
      ))}
    </MapContainer>
  )
}
