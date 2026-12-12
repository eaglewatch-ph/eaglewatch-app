'use client'
import 'leaflet/dist/leaflet.css'
import { useRef } from 'react'
import { MapContainer, Marker, useMapEvents } from 'react-leaflet'
import L from 'leaflet'
import { PH_MAP_OPTIONS } from '@/lib/basemap'
import BasemapTileLayer from '@/components/maps/BasemapTileLayer'

// ---------------------------------------------------------------------------
// Leaflet default-icon fix (webpack/next strips the asset references).
// Mirrors the identical workaround in RosterMap.tsx.
// ---------------------------------------------------------------------------
// @ts-expect-error — _getIconUrl is not in @types/leaflet but exists at runtime
delete L.Icon.Default.prototype._getIconUrl
L.Icon.Default.mergeOptions({
  iconRetinaUrl: 'https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon-2x.png',
  iconUrl: 'https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon.png',
  shadowUrl: 'https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png',
})

// ---------------------------------------------------------------------------
// Click-to-pick helper — mirrors the RadiusDrop helper in DetachmentMap.tsx
// but maps `click` instead of `contextmenu`.
// ---------------------------------------------------------------------------
function ClickPick({ onPick }: { onPick: (lat: number, lng: number) => void }) {
  useMapEvents({
    click(e) {
      onPick(e.latlng.lat, e.latlng.lng)
    },
  })
  return null
}

// ---------------------------------------------------------------------------
// CoordinatePickerMini
// A small (280px tall) Leaflet map with a draggable marker. Clicking the map
// or dragging the marker both call `onPick(lat, lng)`.
// Default center: Metro Manila when no initial coords are provided.
// ---------------------------------------------------------------------------
const METRO_MANILA: [number, number] = [14.5995, 120.9842]

export function CoordinatePickerMini({
  initialLat,
  initialLng,
  onPick,
}: {
  initialLat?: number | null
  initialLng?: number | null
  onPick: (lat: number, lng: number) => void
}) {
  const hasCoords = initialLat != null && initialLng != null
  const center: [number, number] = hasCoords ? [initialLat!, initialLng!] : METRO_MANILA
  const markerRef = useRef<L.Marker | null>(null)

  return (
    <MapContainer {...PH_MAP_OPTIONS}
      center={center}
      zoom={hasCoords ? 15 : 11}
      style={{ height: '280px', width: '100%' }}
      scrollWheelZoom={false}
    >
      <BasemapTileLayer />
      <ClickPick onPick={onPick} />
      {hasCoords && (
        <Marker
          ref={markerRef}
          position={[initialLat!, initialLng!]}
          draggable
          eventHandlers={{
            dragend() {
              const latlng = markerRef.current?.getLatLng()
              if (latlng) onPick(latlng.lat, latlng.lng)
            },
          }}
        />
      )}
    </MapContainer>
  )
}

export default CoordinatePickerMini
