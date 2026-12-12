'use client'
import dynamic from 'next/dynamic'
import type { TerritoryMapProps } from './TerritoryMapView'

// Leaflet touches `window`, so the map loads client-side only (same shape as the detachments MapView.dynamic).
const Inner = dynamic(() => import('./TerritoryMapView'), {
  ssr: false,
  loading: () => <div className="p-6 text-sm text-gray-500">Loading map…</div>,
})

export function TerritoryMapDynamic(props: TerritoryMapProps) {
  return <Inner {...props} />
}
export default TerritoryMapDynamic
