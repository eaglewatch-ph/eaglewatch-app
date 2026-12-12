// app/(showcase)/dashboard/admin/showcase/ShowcaseMapCanvas.tsx
'use client'

// MapLibre GL canvas for the showcase (spec §7 D1). Pins are GPU circle
// layers (glow halo + core) colored by coverage health when the health layer
// is on (uniform accent when off) — NOT DOM markers — so hundreds of sites
// pulse at 60fps (spec risk §12 #7). DOM markers (logo-badged) render only
// for the spotlighted client's sites.

import * as React from 'react'
import Map, { Source, Layer, Marker, type MapRef, type MapLayerMouseEvent } from 'react-map-gl/maplibre'
import 'maplibre-gl/dist/maplibre-gl.css'
import ClientLogo from '@/components/clients/ClientLogo'
import { boundsForPins } from '@/lib/showcase/aggregate'
import type { ShowcaseTheme } from '@/lib/showcase/theme'
import type { PinRecord } from '@/app/dashboard/admin/clients/detachments/map/pin-record'
import type { ShowcaseClient } from '@/lib/showcase/aggregate'
import type { MapPulse } from './ShowcaseApp'
import { bubbleRadius } from '@/lib/trouble/aggregate'
import { CATEGORY_COLORS, type TroubleSite } from '@/lib/trouble/types'
import { TroubleSitePopup } from './TroublePanel'
import { TCWS_COLORS } from '@/lib/pagasa/colors'
import { createTileErrorTrip, fallbackStyleUrl, withCartoKey } from '@/lib/basemap'
import type { AffectedFC } from '@/lib/pagasa/affected-provinces'

type Props = {
  pins: PinRecord[]
  theme: ShowcaseTheme
  spotlightClient: ShowcaseClient | null
  // Click a dot → spotlight its client + highlight that site (null clientId
  // sites — rare — are ignored, since the card is client-scoped).
  onPinSelect: (clientId: string, siteId: string) => void
  // The site currently highlighted from a dot/badge click — gets an emphasized marker.
  highlightedSiteId: string | null
  // Health layer toggle: true = health-encoded colors; false = uniform accent pins.
  healthLayer: boolean
  // Realtime sound-off pulses (D2 fold #2): self-expiring expanding rings.
  pulses: MapPulse[]
  // Tour mode: slower camera moves (5s) + gentle post-settle drift.
  tourActive: boolean
  // Share-link support (D2 fold #1): report camera on every settle; accept an
  // initial camera from a decoded link (suppresses the first auto-framing);
  // fly to a camera on preset apply.
  onCameraChange: (c: { lng: number; lat: number; zoom: number }) => void
  initialCamera: { lng: number; lat: number; zoom: number } | null
  cameraCommand: { camera: { lng: number; lat: number; zoom: number }; nonce: number } | null
  // Trouble layer (PR9)
  troubleActive: boolean
  troubleSites: TroubleSite[]
  onTroubleSiteClick: (s: TroubleSite) => void
  // Realtime critical-incident pulses (PR9b fold f): expanding red rings when
  // a new sa_critical_incidents INSERT fires while the trouble layer is active.
  troublePulses: MapPulse[]
  // Bubble grow animation (PR9b fold g): current scrubber step + play state.
  troubleStep: number
  troublePlaying: boolean
  // Typhoon layer (PR9-typhoon)
  typhoonActive: boolean
  affectedProvinces: AffectedFC
  typhoonSiteLevels: Map<string, number> // built client-side in ShowcaseApp from typhoon.sites
}

// Philippines-framing fallback when there are no pins at all.
const PH_CENTER = { longitude: 121.77, latitude: 12.88, zoom: 5.2 }

// Module-level so its identity is stable across renders (MapLibre reads it once).
const transformCartoRequest = (url: string) => ({ url: withCartoKey(url) })

// Zoom-out floor only. maxBounds is deliberately NOT set: MapLibre zooms IN to
// keep the bounds edge off-screen, which would crop the whole-country framing
// (PH_CENTER, zoom 5.2) on a wide boardroom display.
const SHOWCASE_MIN_ZOOM = 4

// Layer ids are referenced both declaratively (JSX) and imperatively
// (setPaintProperty in the pulse loop) — keep them as constants so a rename
// can't silently break the pulse.
const LAYER_GLOW = 'pin-glow'
const LAYER_CORE = 'pin-core'
const LAYER_TROUBLE = 'trouble-bubbles'
const LAYER_TY_FILL = 'typhoon-fill'
const LAYER_TY_LINE = 'typhoon-outline'
const LAYER_TY_RING = 'typhoon-site-ring'
// Reusable level→color match expression for fill, outline, and the at-risk ring.
const TCWS_MATCH = ['match', ['get', 'level'], 1, TCWS_COLORS[1], 2, TCWS_COLORS[2], 3, TCWS_COLORS[3], 4, TCWS_COLORS[4], 5, TCWS_COLORS[5], '#94a3b8']
const TCWS_SIGNAL_MATCH = ['match', ['get', 'signal'], 1, TCWS_COLORS[1], 2, TCWS_COLORS[2], 3, TCWS_COLORS[3], 4, TCWS_COLORS[4], 5, TCWS_COLORS[5], '#94a3b8']

type HoverInfo = { lng: number; lat: number; name: string }

export default function ShowcaseMapCanvas({ pins, theme, spotlightClient, onPinSelect, highlightedSiteId, healthLayer, pulses, tourActive, onCameraChange, initialCamera, cameraCommand, troubleActive, troubleSites, onTroubleSiteClick, troublePulses, troubleStep, troublePlaying, typhoonActive, affectedProvinces, typhoonSiteLevels }: Props) {
  const mapRef = React.useRef<MapRef>(null)
  const [loaded, setLoaded] = React.useState(false)
  const [hover, setHover] = React.useState<HoverInfo | null>(null)
  const [cursor, setCursor] = React.useState<'grab' | 'pointer'>('grab')

  // A camera that arrived via share link wins over the initial fitBounds —
  // consume the skip exactly once.
  const skipNextFitRef = React.useRef(initialCamera != null)

  const spotlightId = spotlightClient?.id ?? null
  const spotlightPins = React.useMemo(
    () => (spotlightId ? pins.filter((p) => p.clientId === spotlightId) : []),
    [pins, spotlightId],
  )

  const [troublePopup, setTroublePopup] = React.useState<TroubleSite | null>(null)

  // CARTO refusing our key (over the free quota, revoked) fails every request;
  // after a few, switch to a keyless OpenFreeMap style for the rest of the visit.
  const [basemapFallback, setBasemapFallback] = React.useState(false)
  const onCartoError = React.useMemo(() => createTileErrorTrip(() => setBasemapFallback(true)), [])
  React.useEffect(() => { if (!troubleActive) setTroublePopup(null) }, [troubleActive])

  const maxTotal = React.useMemo(() => troubleSites.reduce((m, s) => Math.max(m, s.total), 0), [troubleSites])
  const troubleGeojson = React.useMemo(() => ({
    type: 'FeatureCollection' as const,
    features: troubleSites.map((s) => ({
      type: 'Feature' as const,
      geometry: { type: 'Point' as const, coordinates: [s.lng, s.lat] },
      properties: { id: s.detachmentId, r: bubbleRadius(s.total, maxTotal), color: CATEGORY_COLORS[s.dominant], count: s.rawTotal },
    })),
  }), [troubleSites, maxTotal])
  const troubleById = React.useMemo(() => {
    const m = new globalThis.Map<string, TroubleSite>()
    for (const s of troubleSites) m.set(s.detachmentId, s)
    return m
  }, [troubleSites])

  const geojson = React.useMemo(
    () => ({
      type: 'FeatureCollection' as const,
      features: pins.map((p) => ({
        type: 'Feature' as const,
        geometry: { type: 'Point' as const, coordinates: [p.lng, p.lat] },
        properties: {
          id: p.id,
          name: p.name,
          clientId: p.clientId,
          health: p.health,
          signal: typhoonSiteLevels.get(p.id) ?? 0,
          dimmed: typhoonActive
            ? (typhoonSiteLevels.get(p.id) ?? 0) === 0
            : troubleActive || (spotlightId !== null && p.clientId !== spotlightId),
        },
      })),
    }),
    [pins, spotlightId, troubleActive, typhoonActive, typhoonSiteLevels],
  )

  const healthMatch = (palette: Record<string, string>) =>
    ['match', ['get', 'health'], 'green', palette.green, 'amber', palette.amber, 'red', palette.red, palette.grey]

  // Hover the core pin layer → snap a name tooltip to the pin + pointer cursor.
  // When the typhoon layer is active, hovering a province fill shows a signal tooltip.
  const onMouseMove = React.useCallback((e: MapLayerMouseEvent) => {
    const f = e.features?.[0]
    if (f && f.layer.id === LAYER_TY_FILL) {
      setCursor('pointer')
      setHover({ lng: e.lngLat.lng, lat: e.lngLat.lat, name: `${f.properties?.name ?? ''} · Signal No. ${f.properties?.level ?? ''}` })
      return
    }
    if (f && f.geometry.type === 'Point') {
      const [lng, lat] = f.geometry.coordinates as [number, number]
      setCursor('pointer')
      setHover({ lng, lat, name: String(f.properties?.name ?? '') })
    } else {
      setCursor('grab')
      setHover(null)
    }
  }, [])

  // Click a dot → spotlight its client + highlight the site (client-scoped card,
  // so clientless dots are ignored). When the trouble layer is active, bubble
  // clicks take priority and open the site popup.
  const onClick = React.useCallback(
    (e: MapLayerMouseEvent) => {
      const f = e.features?.[0]
      if (f && f.layer.id === LAYER_TROUBLE) {
        const s = troubleById.get(String(f.properties?.id))
        if (s) { setTroublePopup(s); onTroubleSiteClick(s) }
        return
      }
      const clientId = f?.properties?.clientId
      const siteId = f?.properties?.id
      if (clientId && siteId) onPinSelect(String(clientId), String(siteId))
    },
    [onPinSelect, troubleById, onTroubleSiteClick],
  )

  // Ref mirror for tourActive: the framing effect's deps deliberately stay
  // [spotlightId, loaded] — reading via ref avoids re-framing on tour toggle.
  const tourActiveRef = React.useRef(tourActive)
  React.useEffect(() => { tourActiveRef.current = tourActive }, [tourActive])

  // Camera: frame everything on load; frame the spotlighted client's sites on
  // selection; back to everything on clear. Generous bottom padding clears the
  // logo rail + spotlight card.
  React.useEffect(() => {
    if (skipNextFitRef.current) { skipNextFitRef.current = false; return }
    const map = mapRef.current
    if (!map || !loaded) return
    const target = spotlightId ? spotlightPins : pins
    const b = boundsForPins(target)
    if (!b) return
    map.fitBounds([[b[0], b[1]], [b[2], b[3]]], {
      padding: { top: 130, bottom: 210, left: 90, right: 90 },
      maxZoom: spotlightId ? 13.5 : 7.5,
      duration: tourActiveRef.current ? 5000 : 2200,
      essential: true,
    })
  }, [spotlightId, loaded]) // eslint-disable-line react-hooks/exhaustive-deps

  // Tour drift (spec: "slow camera drift"): once the spotlight flyTo settles,
  // a gentle 8s pull-back so the dwell reads as a cinematic float rather than
  // a freeze-frame. Skipped under prefers-reduced-motion.
  React.useEffect(() => {
    const map = mapRef.current?.getMap()
    if (!map || !loaded || !tourActive || !spotlightId) return
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const onIdle = () => {
      map.easeTo({ zoom: map.getZoom() - 0.4, duration: 8000, easing: (t: number) => t })
    }
    map.once('idle', onIdle)
    return () => { map.off('idle', onIdle) }
  }, [spotlightId, tourActive, loaded])

  // Preset apply: fly to the requested camera. Declared after the framing
  // effects so that when a preset sets spotlight+camera in one commit, this
  // flyTo runs last and wins (MapLibre cancels the in-flight fitBounds).
  React.useEffect(() => {
    const map = mapRef.current
    if (!map || !loaded || !cameraCommand) return
    map.flyTo({
      center: [cameraCommand.camera.lng, cameraCommand.camera.lat],
      zoom: cameraCommand.camera.zoom,
      duration: 1800,
      essential: true,
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cameraCommand?.nonce, loaded])

  // Glow pulse: one setPaintProperty per frame animates ALL pins on the GPU.
  // Skipped entirely under prefers-reduced-motion.
  React.useEffect(() => {
    const map = mapRef.current?.getMap()
    if (!map || !loaded) return
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    let raf = 0
    const dimmedGlow = theme.dimOpacity * 0.4
    const tick = (now: number) => {
      const phase = (now % 2600) / 2600
      const pulse = 0.32 + 0.28 * (0.5 + 0.5 * Math.sin(phase * Math.PI * 2))
      if (map.getLayer(LAYER_GLOW)) {
        map.setPaintProperty(LAYER_GLOW, 'circle-opacity',
          ['case', ['get', 'dimmed'], dimmedGlow, pulse] as never)
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [loaded, theme])

  // Bubble grow: on each troubleStep change during play, ease circle-radius
  // from 25% → 100% via easeOutCubic. Snaps to full under prefers-reduced-motion
  // or when paused. Mirrors the glow-pulse rAF pattern above.
  React.useEffect(() => {
    const map = mapRef.current?.getMap()
    if (!map || !troubleActive) return
    if (!map.getLayer(LAYER_TROUBLE)) return
    const reduce = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    const setScale = (t: number) =>
      map.setPaintProperty(LAYER_TROUBLE, 'circle-radius', ['*', ['get', 'r'], t] as never)
    if (reduce || !troublePlaying) { setScale(1); return }
    let raf = 0
    const start = performance.now()
    const DUR = 450
    const tick = (now: number) => {
      const p = Math.min(1, (now - start) / DUR)
      const eased = 1 - Math.pow(1 - p, 3) // easeOutCubic
      setScale(0.25 + 0.75 * eased)        // start visible so bubbles never vanish
      if (p < 1) raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => { cancelAnimationFrame(raf); if (map.getLayer(LAYER_TROUBLE)) setScale(1) }
  }, [troubleActive, troubleStep, troublePlaying])

  return (
    <Map
      ref={mapRef}
      mapStyle={basemapFallback ? fallbackStyleUrl(theme.styleUrl) : theme.styleUrl}
      minZoom={SHOWCASE_MIN_ZOOM}
      onError={(e) => {
        const url = (e.error as { url?: string } | undefined)?.url ?? ''
        if (url.includes('cartocdn.com')) onCartoError()
      }}
      // CARTO keys the style, tiles.json, vector tiles, sprites and glyphs alike.
      transformRequest={transformCartoRequest}
      initialViewState={initialCamera
        ? { longitude: initialCamera.lng, latitude: initialCamera.lat, zoom: initialCamera.zoom }
        : PH_CENTER}
      onLoad={() => setLoaded(true)}
      attributionControl={{ compact: true }}
      style={{ width: '100%', height: '100%' }}
      dragRotate={false}
      interactiveLayerIds={troubleActive ? [LAYER_TROUBLE, LAYER_CORE] : typhoonActive ? [LAYER_TY_FILL, LAYER_CORE] : [LAYER_CORE]}
      cursor={cursor}
      onMouseMove={onMouseMove}
      onClick={onClick}
      onMoveEnd={(e) => {
        const c = e.viewState
        onCameraChange({ lng: c.longitude, lat: c.latitude, zoom: c.zoom })
      }}
    >
      <Source id="sites" type="geojson" data={geojson}>
        <Layer
          id={LAYER_GLOW}
          type="circle"
          paint={{
            'circle-radius': ['interpolate', ['linear'], ['zoom'], 4, 7, 9, 13, 13, 20] as never,
            'circle-color': (healthLayer ? healthMatch(theme.glow) : theme.chrome.accent) as never,
            'circle-blur': 1.1,
            'circle-opacity': ['case', ['get', 'dimmed'], theme.dimOpacity * 0.4, 0.45] as never,
          }}
        />
        <Layer
          id={LAYER_CORE}
          type="circle"
          paint={{
            'circle-radius': ['interpolate', ['linear'], ['zoom'], 4, 2.5, 9, 4.5, 13, 6.5] as never,
            'circle-color': (healthLayer ? healthMatch(theme.pin) : theme.chrome.accent) as never,
            'circle-stroke-color': theme.pinStroke,
            'circle-stroke-width': 1,
            'circle-opacity': ['case', ['get', 'dimmed'], theme.dimOpacity, 1] as never,
            'circle-stroke-opacity': ['case', ['get', 'dimmed'], theme.dimOpacity, 1] as never,
          }}
        />
        <Layer
          id={LAYER_TY_RING}
          type="circle"
          filter={['>', ['get', 'signal'], 0] as never}
          layout={{ visibility: typhoonActive ? 'visible' : 'none' }}
          paint={{
            'circle-radius': ['interpolate', ['linear'], ['zoom'], 4, 6, 9, 10, 13, 16] as never,
            'circle-color': 'rgba(0,0,0,0)',
            'circle-stroke-color': TCWS_SIGNAL_MATCH as never,
            'circle-stroke-width': 2.5,
            'circle-stroke-opacity': 0.95,
          }}
        />
      </Source>

      {troubleActive && (
        <Source id="trouble" type="geojson" data={troubleGeojson}>
          <Layer
            id={LAYER_TROUBLE}
            type="circle"
            paint={{
              'circle-radius': ['get', 'r'] as never,
              'circle-color': ['get', 'color'] as never,
              'circle-opacity': 0.82,
              'circle-stroke-color': '#ffffff',
              'circle-stroke-width': 1.5,
            }}
          />
        </Source>
      )}
      {typhoonActive && affectedProvinces.features.length > 0 && (
        <Source id="typhoon-areas" type="geojson" data={affectedProvinces as never}>
          <Layer id={LAYER_TY_FILL} type="fill" paint={{ 'fill-color': TCWS_MATCH as never, 'fill-opacity': 0.26 }} />
          <Layer id={LAYER_TY_LINE} type="line" paint={{ 'line-color': TCWS_MATCH as never, 'line-width': 1.5, 'line-opacity': 0.7 }} />
        </Source>
      )}
      {troubleActive && troublePopup && (
        <Marker longitude={troublePopup.lng} latitude={troublePopup.lat} anchor="bottom" offset={[0, -10]} style={{ zIndex: 6 }}>
          <TroubleSitePopup site={troublePopup} theme={theme} />
        </Marker>
      )}

      {/* Hover tooltip: site name, snapped to the pin, never intercepts pointer. */}
      {hover && (
        <Marker longitude={hover.lng} latitude={hover.lat} anchor="bottom" offset={[0, -14]} style={{ pointerEvents: 'none', zIndex: 5 }}>
          <div
            className="whitespace-nowrap rounded-md px-2 py-1 text-[11px] font-medium shadow-lg backdrop-blur-md"
            style={{ background: theme.chrome.panel, border: `1px solid ${theme.chrome.panelBorder}`, color: theme.chrome.text }}
          >
            {hover.name}
          </div>
        </Marker>
      )}

      {/* Realtime sound-off pulses (D2): expanding rings at the site, self-expiring.
          DOM markers are fine — events are sparse (~300/day). animate-ping is
          suppressed for prefers-reduced-motion via motion-reduce:hidden. */}
      {pulses.map((p) => {
        const ring = healthLayer ? theme.glow[p.health] : theme.chrome.accent
        return (
          <Marker key={p.key} longitude={p.lng} latitude={p.lat} anchor="center" style={{ pointerEvents: 'none', zIndex: 4 }}>
            <span className="relative flex h-10 w-10 items-center justify-center motion-reduce:hidden" aria-hidden>
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full opacity-50" style={{ background: ring }} />
              <span className="absolute inline-flex h-5 w-5 animate-ping rounded-full opacity-75 [animation-delay:300ms]" style={{ background: ring }} />
            </span>
          </Marker>
        )
      })}

      {/* Realtime critical-incident pulses (PR9b fold f): same expanding-ring
          pattern as soundoff pulses but forced to the critical red color and
          only rendered when the trouble layer is active. animate-ping is
          suppressed for prefers-reduced-motion via motion-reduce:hidden. */}
      {troubleActive && troublePulses.map((p) => (
        <Marker key={p.key} longitude={p.lng} latitude={p.lat} anchor="center" style={{ pointerEvents: 'none', zIndex: 5 }}>
          <span className="relative flex h-10 w-10 items-center justify-center motion-reduce:hidden" aria-hidden>
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full opacity-50" style={{ background: CATEGORY_COLORS.critical }} />
            <span className="absolute inline-flex h-5 w-5 animate-ping rounded-full opacity-75 [animation-delay:300ms]" style={{ background: CATEGORY_COLORS.critical }} />
          </span>
        </Marker>
      ))}

      {/* Logo-badged pins for the spotlighted client (spec: "logo-badged pins
          at spotlight zoom"). Small set — DOM markers are fine here. The
          highlighted site (from a dot/badge click) gets an emphasized badge;
          clicking a badge re-highlights that site in the card. */}
      {spotlightClient &&
        spotlightPins.map((p) => {
          const hi = p.id === highlightedSiteId
          const badgeGlow = healthLayer ? theme.glow[p.health] : theme.chrome.accent
          return (
            <Marker key={p.id} longitude={p.lng} latitude={p.lat} anchor="center">
              {/* tap-ok: map pin — the visible rounded badge IS the box, and fitBounds packs
                  every site of the spotlighted client into one viewport, so a 44px box
                  (TAP_ICON_ALWAYS, the floor declined here) would overlap neighbouring pins
                  and steal their taps. The same site is reachable at 44px from SpotlightCard. */}
              <div
                role="button"
                tabIndex={0}
                onClick={() => onPinSelect(spotlightClient.id, p.id)}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onPinSelect(spotlightClient.id, p.id) } }}
                className={`cursor-pointer rounded-xl shadow-lg ${hi ? 'ring-4' : 'ring-2'}`}
                style={{ boxShadow: `0 0 ${hi ? 28 : 18}px ${badgeGlow}`, ['--tw-ring-color' as never]: badgeGlow as never }}
                title={p.health === 'pooled' ? p.name : `${p.name} — ${p.onDuty}/${p.authorized} on duty`}
              >
                <ClientLogo name={spotlightClient.name} logoUrl={spotlightClient.logoUrl} size={hi ? 34 : 26} />
              </div>
            </Marker>
          )
        })}
    </Map>
  )
}
