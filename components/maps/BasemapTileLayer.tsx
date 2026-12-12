'use client'

// The one basemap layer for every react-leaflet map: CARTO tiles with the
// tile-saving options, switching to keyless OpenStreetMap tiles for the rest
// of the visit once CARTO refuses ours (over the free quota, key revoked).
// Remounts on the switch (`key`) so the attribution follows the provider.

import { useMemo, useState } from 'react'
import { TileLayer } from 'react-leaflet'
import {
  CARTO_ATTRIBUTION,
  OSM_ATTRIBUTION,
  OSM_TILE_URL,
  TILE_SAVING_OPTIONS,
  cartoRasterUrl,
  createTileErrorTrip,
  type CartoRasterStyle,
} from '@/lib/basemap'

export default function BasemapTileLayer({ style = 'light_all' }: { style?: CartoRasterStyle }) {
  const [fallback, setFallback] = useState(false)
  const onTileError = useMemo(() => createTileErrorTrip(() => setFallback(true)), [])

  if (fallback) {
    return <TileLayer key="osm" url={OSM_TILE_URL} attribution={OSM_ATTRIBUTION} maxZoom={19} {...TILE_SAVING_OPTIONS} />
  }
  return (
    <TileLayer
      key="carto"
      url={cartoRasterUrl(style)}
      attribution={CARTO_ATTRIBUTION}
      {...TILE_SAVING_OPTIONS}
      eventHandlers={{ tileerror: onTileError }}
    />
  )
}
