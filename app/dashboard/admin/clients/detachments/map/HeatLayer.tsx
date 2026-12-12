'use client'
// leaflet.heat overlay for the ops map (Map PR8 §4.3). useMap child; the plugin
// touches window + registers L.heatLayer at import, so it's dynamic-imported
// inside the effect (the map tree is ssr:false, but be explicit). Intensity
// normalizes to the VISIBLE max (recomputed on move/zoom) so one giant site can't
// flatten the rest.
import { useEffect, useRef } from 'react'
import { useMap } from 'react-leaflet'
import type L from 'leaflet'
import { normalizeHeatPoints } from '@/lib/map-lenses/heat'

type HeatPin = { id: string; lat: number; lng: number }

const HEAT_OPTIONS = { radius: 28, blur: 20, maxZoom: 17, minOpacity: 0.25 } as const

export function HeatLayer({ pins, valueById }: { pins: HeatPin[]; valueById: Record<string, number> }) {
  const map = useMap()
  const layerRef = useRef<any>(null)

  useEffect(() => {
    let cancelled = false
    let cleanup: (() => void) | undefined

    ;(async () => {
      await import('leaflet.heat') // registers L.heatLayer (side-effect import)
      if (cancelled) return
      const Lmod = (await import('leaflet')).default as typeof L & { heatLayer: (pts: any[], opts: any) => any }

      const recompute = () => {
        const b = map.getBounds()
        const isVisible = (lat: number, lng: number) => b.contains([lat, lng])
        const points = normalizeHeatPoints(pins, valueById, isVisible)
        if (layerRef.current) {
          layerRef.current.setLatLngs(points)
        } else {
          layerRef.current = (Lmod as any).heatLayer(points, HEAT_OPTIONS).addTo(map)
        }
      }
      recompute()
      map.on('moveend', recompute)
      map.on('zoomend', recompute)
      cleanup = () => {
        map.off('moveend', recompute)
        map.off('zoomend', recompute)
        if (layerRef.current) { map.removeLayer(layerRef.current); layerRef.current = null }
      }
    })()

    return () => {
      cancelled = true
      cleanup?.()
    }
    // Rebuild when pins or the metric values change.
  }, [map, pins, valueById])

  return null
}
