'use client'
import { MapContainer, TileLayer, CircleMarker, Popup } from 'react-leaflet'
import 'leaflet/dist/leaflet.css'
import { TONE_COLORS, type MapPoint } from './map-types'

export default function ReconcileMap({ points }: { points: MapPoint[] }) {
  const lats = points.map((p) => p.latitude), lngs = points.map((p) => p.longitude)
  const bounds: [[number, number], [number, number]] | undefined = points.length
    ? [[Math.min(...lats), Math.min(...lngs)], [Math.max(...lats), Math.max(...lngs)]]
    : undefined
  return (
    <MapContainer
      {...(bounds ? { bounds, boundsOptions: { padding: [24, 24] as [number, number], maxZoom: 13 } } : { center: [14.6, 121.0] as [number, number], zoom: 10 })}
      style={{ height: '100%', width: '100%' }} scrollWheelZoom={false}
    >
      <TileLayer url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" attribution="&copy; OpenStreetMap" />
      {points.map((p) => (
        <CircleMarker key={p.id} center={[p.latitude, p.longitude]} radius={7}
          pathOptions={{ color: TONE_COLORS[p.tone], fillColor: TONE_COLORS[p.tone], fillOpacity: 0.7, weight: 2 }}>
          <Popup>
            <div className="text-sm">
              <div className="font-semibold">{p.name}</div>
              <div>{p.statusLabel}</div>
              <div>{p.guards}</div>
              {p.note && <div className="text-gray-500">{p.note}</div>}
            </div>
          </Popup>
        </CircleMarker>
      ))}
    </MapContainer>
  )
}
