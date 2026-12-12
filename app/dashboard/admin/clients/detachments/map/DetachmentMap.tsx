'use client'
import { useShortcutSection } from '@/components/shortcuts/ShortcutsContext'
import { useSingleKeyShortcutsEnabled } from '@/components/shortcuts/SingleKeyShortcuts'
import { isCharacterKey, shouldIgnoreShortcutKey } from '@/lib/shortcuts/single-key'
import 'leaflet/dist/leaflet.css'
import React, { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { MapContainer, Marker, Popup, Tooltip, useMap, Circle, useMapEvents } from 'react-leaflet'
import MarkerClusterGroup from 'react-leaflet-cluster'
import L from 'leaflet'
import { useIsMobile } from '@/lib/use-is-mobile'
import { MapBottomSheet } from './MapBottomSheet'
import { MapSearchBox } from './MapSearchBox'
import { MapLegend } from './MapLegend'
import { DENSITY_NOTCHES, clampDensityIndex, readStoredDensity, writeStoredDensity } from './density'
import { DensityControl } from './DensityControl'
import type { LensPin } from '@/lib/map-lenses/types'
import { pinTooltipText } from './pin-tooltip'
import { pinLabelText } from './pin-label'
import { readStoredLabelMode, writeStoredLabelMode, shouldShowLabels, type LabelMode } from './label-mode'
import { readStoredViewport, writeStoredViewport } from './viewport'
import { HeatLayer } from './HeatLayer'
import { markerDotMode } from './dot-mode'
import { sitesWithinRadius, nearestSites, sitesBySupervisor, geoSiteOfPin, type GeoSite } from '@/lib/map-lenses/proximity'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { PH_MAP_OPTIONS } from '@/lib/basemap'
import BasemapTileLayer from '@/components/maps/BasemapTileLayer'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'

// The lens-agnostic Leaflet shell. A lens supplies the per-pin marker icon, the
// cluster icon (over the child pins), and the popup/sheet body; the shell owns
// clustering, fullscreen, mobile sheet, density, locate-me and fit-bounds. Each
// marker carries its full `LensPin` as a construction-time Leaflet option
// (`lensPin`) so the cluster icon can read every child pin (same proven pattern
// the coverage donut used with `detType`/`detHealth`).
export type NearbySite = { id: string; name: string; km: number; minutes: number | null }
export type ProximityInfo = { nearest: NearbySite[]; supervisorSites: NearbySite[]; dcName: string | null }

export type MapLensRuntime = {
  key: string
  // Per-pin marker icon. `pin.fillColor`/`pin.shape`/`pin.badge`/`pin.faded` already lens-encoded.
  markerIcon: (pin: LensPin, mobile: boolean, dots: boolean) => L.DivIcon
  // Cluster icon over the child markers (each marker carries `pin` via options.lensPin).
  clusterIcon: (children: LensPin[], mobile: boolean) => L.DivIcon
  // Popup/sheet body for a pin. `openCommandCenter` is provided by the shell.
  renderBody: (
    pin: LensPin,
    helpers: { openCommandCenter: () => void; closePopup: () => void; proximity: ProximityInfo },
  ) => ReactNode
}

const USER_LOCATION_ICON = L.divIcon({
  className: '',
  iconSize: [22, 22],
  iconAnchor: [11, 11],
  html: `<span data-testid="user-location" style="display:block;width:22px;height:22px"><svg width="22" height="22"><circle cx="11" cy="11" r="7" fill="#2563eb" stroke="#fff" stroke-width="3"/></svg></span>`,
})

// Frame the map on a filter change. With a stored viewport for THIS filter-state
// (viewportKey), restore it (the user's last camera for that view); otherwise fit
// the plotted pins (first time on this filter). We key off the framed membership
// string so the restore/fit is idempotent under React StrictMode's double effect
// invocation (dev). Cold-load: the <MapContainer> initializer already applied the
// stored viewport; the empty-set guard below avoids yanking it to PH-bounds before
// the first real pin-set is adopted.
function FitBounds({ pins, viewportKey }: { pins: LensPin[]; viewportKey?: string }) {
  const map = useMap()
  const membership = pins.map((p) => p.id).join(',')
  const framedRef = useRef<string | null>(null)
  useEffect(() => {
    if (pins.length === 0) {
      // Don't yank a freshly-restored cold-load viewport before adopting a real set.
      if (framedRef.current === null && readStoredViewport(viewportKey)) return
      map.setView([12.8, 121.8], 6)
      framedRef.current = ''
      return
    }
    if (membership === framedRef.current) return // same set (or StrictMode re-run) → no-op
    framedRef.current = membership
    const stored = readStoredViewport(viewportKey)
    if (stored) {
      map.setView(stored.center, stored.zoom)
    } else {
      map.fitBounds(L.latLngBounds(pins.map((p) => [p.lat, p.lng])), { padding: [40, 40], maxZoom: 15 })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [membership, viewportKey, map])
  return null
}

// Persist zoom/center per filter-state on every user pan/zoom. Disabled while the
// filter has no pins so an empty filter's PH-bounds reset never pollutes a key.
function ViewportPersistence({ viewportKey, active }: { viewportKey?: string; active: boolean }) {
  const map = useMap()
  useEffect(() => {
    if (!active) return
    const save = () => {
      const c = map.getCenter()
      writeStoredViewport({ center: [c.lat, c.lng], zoom: map.getZoom() }, viewportKey)
    }
    map.on('moveend', save)
    map.on('zoomend', save)
    return () => { map.off('moveend', save); map.off('zoomend', save) }
  }, [map, viewportKey, active])
  return null
}

// Track the live zoom so the shell can gate always-on labels. Seeds from the
// current zoom on mount, then follows every zoomend.
function ZoomWatcher({ onZoom }: { onZoom: (z: number) => void }) {
  const map = useMap()
  useEffect(() => {
    onZoom(map.getZoom())
    const h = () => onZoom(map.getZoom())
    map.on('zoomend', h)
    return () => { map.off('zoomend', h) }
  }, [map, onZoom])
  return null
}

// Right-click (desktop) / long-press (touch) drops a radius origin (Map PR8 §4.7).
function RadiusDrop({ onDrop }: { onDrop: (lat: number, lng: number) => void }) {
  useMapEvents({
    contextmenu(e) {
      ;(e.originalEvent as Event | undefined)?.preventDefault?.()
      onDrop(e.latlng.lat, e.latlng.lng)
    },
  })
  return null
}

export function DetachmentMap({
  pins, lens, onOpenDrawer, remountKey, legendSlot, viewportKey, displayMode, heatValueById, bubbleMode,
}: {
  pins: LensPin[]
  lens: MapLensRuntime
  onOpenDrawer: (pin: LensPin) => void
  remountKey?: string | null // cluster-group remount trigger (coverage: coverageVersion; workforce: counts version)
  legendSlot?: ReactNode // lens legend overlay; defaults to the coverage <MapLegend/>
  viewportKey?: string // filter-state suffix → per-view viewport memory (item 7)
  displayMode?: 'pins' | 'heat'
  heatValueById?: Record<string, number>
  /** When true, pins are rendered DIRECTLY (no MarkerClusterGroup) — used for
   *  trouble bubbles which are pre-aggregated one-per-site and must NOT cluster. */
  bubbleMode?: boolean
}) {
  const mapRef = useRef<L.Map | null>(null)
  const isMobile = useIsMobile()
  // Pin-density slider (PR1). The notch index is persisted per user; reading
  // localStorage in the initializer is safe — this tree mounts client-only
  // (MapView.dynamic is ssr:false), so there's no SSR markup to mismatch.
  const [densityIdx, setDensityIdx] = useState(readStoredDensity)
  // Restore the user's last viewport for THIS filter-state (client-only mount → SSR-safe).
  const [initialViewport] = useState(() => readStoredViewport(viewportKey))
  const notch = DENSITY_NOTCHES[clampDensityIndex(densityIdx)]
  const onDensityChange = useCallback((i: number) => {
    const next = clampDensityIndex(i)
    setDensityIdx(next)
    writeStoredDensity(next)
  }, [])
  const [selectedPin, setSelectedPin] = useState<LensPin | null>(null)

  // Label mode: always-on permanent pin labels (zoom-gated in 'auto', always in 'on',
  // never in 'off'). Persisted to localStorage; desktop-only (mobile uses bottom-sheet).
  const [zoom, setZoom] = useState(initialViewport?.zoom ?? 6)
  const [labelMode, setLabelMode] = useState<LabelMode>(readStoredLabelMode)
  const cycleLabelMode = useCallback(() => {
    setLabelMode((m) => {
      const next: LabelMode = m === 'auto' ? 'on' : m === 'on' ? 'off' : 'auto'
      writeStoredLabelMode(next)
      return next
    })
  }, [])
  const showLabels = !isMobile && shouldShowLabels(labelMode, zoom)

  // If a filter change removes the selected pin from the result set, close the
  // mobile sheet (desktop's <Popup> unmounts with its marker; the sheet needs this
  // explicitly).
  useEffect(() => {
    if (selectedPin && !pins.some((p) => p.id === selectedPin.id)) {
      setSelectedPin(null)
    }
  }, [pins, selectedPin])

  // Bottom sheet covers the lower part of the screen — pan the tapped pin up
  // so it stays visible above the sheet. One projected-offset panTo (NOT panTo
  // followed by panBy — the second call cancels the first).
  function selectPin(p: LensPin) {
    setPeek(null)
    setSelectedPin(p)
    const m = mapRef.current
    if (!m) return
    const z = m.getZoom()
    const target = m.project([p.lat, p.lng], z).add([0, Math.round(m.getSize().y * 0.28)])
    m.panTo(m.unproject(target, z), { animate: true })
  }

  const [userLoc, setUserLoc] = useState<[number, number] | null>(null)
  const [geoMsg, setGeoMsg] = useState<string | null>(null)

  // Mobile long-press "peek": a transient label (same text as the desktop hover
  // tooltip) shown on a marker long-press without opening the bottom sheet.
  const [peek, setPeek] = useState<string | null>(null)
  const peekTimer = useResetTimer()
  const showPeek = useCallback((text: string) => {
    setPeek(text)
    peekTimer.after(() => setPeek(null), 2500)
  }, [peekTimer])

  const [fullscreen, setFullscreen] = useState(false)

  const searchRef = useRef<HTMLInputElement>(null)
  const flyToPin = useCallback((p: LensPin) => {
    mapRef.current?.flyTo([p.lat, p.lng], Math.max(mapRef.current.getZoom(), 15))
    if (isMobile) selectPin(p)
  }, [isMobile])

  const [radiusOrigin, setRadiusOrigin] = useState<[number, number] | null>(null)
  const [radiusKm, setRadiusKm] = useState(5)
  const radiusResult = useMemo(() => {
    if (!radiusOrigin) return null
    const geo: GeoSite[] = pins.map(geoSiteOfPin)
    return sitesWithinRadius({ lat: radiusOrigin[0], lng: radiusOrigin[1] }, geo, radiusKm)
  }, [radiusOrigin, radiusKm, pins])

  // After the container resizes (full-screen toggle), Leaflet must re-measure or
  // tiles render half-blank. Do it after the DOM reflow, not in the click handler.
  useEffect(() => {
    const id = requestAnimationFrame(() => mapRef.current?.invalidateSize())
    return () => cancelAnimationFrame(id)
  }, [fullscreen])

  // Escape hatch from a saved viewport: reframe to all currently plotted pins
  // (or PH bounds when none). Does NOT clear the stored viewport. useCallback so
  // the keyboard handler (deps include fitAll) re-binds when pins change.
  const fitAll = useCallback(() => {
    const m = mapRef.current
    if (!m) return
    if (pins.length === 0) { m.setView([12.8, 121.8], 6); return }
    m.fitBounds(L.latLngBounds(pins.map((p) => [p.lat, p.lng])), { padding: [40, 40], maxZoom: 15 })
  }, [pins])

  // Keyboard shortcuts (matches the showcase map's guard convention): F = fit-all,
  // Esc = a priority ladder (exit fullscreen → close mobile sheet → close popup).
  // Ignored while typing in a form field or with a modifier held. / and F are
  // character keys (off with single-key shortcuts off); Esc is not. Only those two
  // guards ever applied here, so the menu / modal / already-handled checks stay off.
  const singleKey = useSingleKeyShortcutsEnabled()
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (shouldIgnoreShortcutKey(e, { ignoreMenus: false, ignoreModals: false, ignoreDefaultPrevented: false })) return
      if (!singleKey && isCharacterKey(e.key)) return
      if (e.key === '/') { e.preventDefault(); searchRef.current?.focus(); return }
      if (e.key === 'f' || e.key === 'F') { fitAll(); return }
      if (e.key === 'Escape') {
        if (fullscreen) { setFullscreen(false); return }
        if (radiusOrigin) { setRadiusOrigin(null); return }
        if (selectedPin) { setSelectedPin(null); return }
        mapRef.current?.closePopup()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [fullscreen, selectedPin, fitAll, radiusOrigin, singleKey])

  useShortcutSection({
    title: 'Map',
    items: [
      { keys: ['/'], label: 'Search detachments' },
      { keys: ['F'], label: 'Fit every pin in view' },
      { keys: ['Esc'], label: 'Exit full screen, then clear the radius, selected pin or popup' },
    ],
  })

  function locateMe() {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setGeoMsg('Location isn’t available on this device.')
      return
    }
    setGeoMsg(null)
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const ll: [number, number] = [pos.coords.latitude, pos.coords.longitude]
        setUserLoc(ll)
        mapRef.current?.flyTo(ll, 14)
      },
      () => setGeoMsg('Couldn’t get your location (permission denied or unavailable).'),
      { enableHighAccuracy: true, timeout: 8000 },
    )
  }

  const clusterIconFn = useCallback((c: any) => {
    const children: LensPin[] = c.getAllChildMarkers().map((m: any) => m.options.lensPin as LensPin)
    return lens.clusterIcon(children, isMobile)
  }, [lens, isMobile])

  const dotMode = markerDotMode(zoom)
  const geoSites: GeoSite[] = useMemo(
    () => pins.map(geoSiteOfPin),
    [pins],
  )
  const proximityFor = useCallback((p: LensPin): ProximityInfo => {
    const focus: GeoSite = { id: p.id, name: p.name, lat: p.lat, lng: p.lng, dcEmployeeId: p.dcEmployeeId ?? null }
    return {
      nearest: nearestSites(focus, geoSites, 5).map((s) => ({ id: s.id, name: s.name, km: s.km, minutes: s.minutes })),
      supervisorSites: sitesBySupervisor(focus, geoSites).map((s) => ({ id: s.id, name: s.name, km: s.km, minutes: s.minutes })),
      dcName: p.dcName ?? null,
    }
  }, [geoSites])

  return (
    <div
      data-testid="detachment-map"
      data-fullscreen={fullscreen ? 'true' : 'false'}
      className={
        fullscreen
          ? 'fixed inset-0 z-[2000] w-screen h-dvh bg-white'
          : 'relative h-[72dvh] w-full rounded-lg overflow-hidden border border-gray-200'
      }
    >
      {/*
        Isolated map layer. `isolate` creates a stacking context so Leaflet's
        internal z-indexes (panes/markers ~600) and the absolute controls/legend
        (z-[1000]) stay CONTAINED here and don't paint over the Command Drawer — a
        z-50 shadcn Sheet portaled to <body> — when it opens from a pin's "Open
        command center". (Without this the map bled over the drawer's lower half.)
        MapBottomSheet is deliberately kept OUTSIDE this layer (a direct child of
        the wrapper) so its z-[1100] stacking is unchanged: root-level in normal
        mode, and inside the z-[2000] wrapper in fullscreen.
      */}
      <div className="absolute inset-0 isolate">
      <MapContainer {...PH_MAP_OPTIONS} ref={mapRef} center={initialViewport?.center ?? [12.8, 121.8]} zoom={initialViewport?.zoom ?? 6} style={{ height: '100%', width: '100%' }} scrollWheelZoom>
        <BasemapTileLayer />
        <FitBounds pins={pins} viewportKey={viewportKey} />
        <ViewportPersistence viewportKey={viewportKey} active={pins.length > 0} />
        <ZoomWatcher onZoom={setZoom} />
        <RadiusDrop onDrop={(lat, lng) => setRadiusOrigin([lat, lng])} />
        {displayMode !== 'heat' ? (
          bubbleMode ? (
            // Non-clustered bubble render path (trouble lens). Pins are pre-aggregated
            // one-per-site and must NOT be clustered — variable-radius SVG circles
            // sized by weighted incident count. Uses the same selectedPin/Popup/
            // MapBottomSheet machinery as the clustered path; only the wrapper differs.
            // Modeled on the displayMode==='heat' branch which also bypasses the cluster
            // group. The key here mirrors the cluster-group key so lens/data switches
            // remount cleanly.
            <React.Fragment key={`${remountKey ?? 'init'}:${lens.key}:bubble`}>
              {pins.map((p) => (
                <Marker
                  key={p.id}
                  position={[p.lat, p.lng]}
                  icon={lens.markerIcon(p, isMobile, false)}
                  opacity={p.faded ? 0.35 : 1}
                  eventHandlers={isMobile ? {
                    click: () => selectPin(p),
                    contextmenu: (e) => {
                      ;(e as { originalEvent?: Event }).originalEvent?.preventDefault?.()
                      showPeek(pinTooltipText(p))
                    },
                  } : undefined}
                >
                  {!isMobile && (
                    <>
                      {showLabels ? (
                        <Tooltip key="perm" permanent direction="top" offset={[0, -34]} opacity={1} className="det-map-label">
                          {pinLabelText(p)}
                        </Tooltip>
                      ) : (
                        <Tooltip key="hover" direction="top" offset={[0, -34]} opacity={1}>
                          {pinTooltipText(p)}
                        </Tooltip>
                      )}
                      <Popup>
                        {lens.renderBody(p, {
                          openCommandCenter: () => { mapRef.current?.closePopup(); setFullscreen(false); onOpenDrawer(p) },
                          closePopup: () => mapRef.current?.closePopup(),
                          proximity: proximityFor(p),
                        })}
                      </Popup>
                    </>
                  )}
                </Marker>
              ))}
            </React.Fragment>
          ) : (
            <>
              {/*
                `key` remounts the entire cluster group whenever the data version
                (remountKey), the density notch, OR the active lens changes. Three
                reasons one keyed remount covers: (1) construction-time marker options
                (lensPin) don't re-apply on a React prop update — without it the cluster
                donut would keep PRE-refresh data; (2) leaflet.markercluster reads
                maxClusterRadius / disableClusteringAtZoom only at construction, so a
                notch change must rebuild the group; (3) a lens switch must rebuild
                markers with the new lens's icons. Note: at zoom ≥ disableClusteringAtZoom
                the pins render unclustered, so exactly-coincident (city-centroid
                approximate) pins overlap instead of spiderfying — owner-accepted tradeoff
                (spec §4 A1, "city zoom = no bubbles").
              */}
              <MarkerClusterGroup
                key={`${remountKey ?? 'init'}:${notch.key}:${lens.key}:${dotMode ? 'd' : ''}`}
                iconCreateFunction={clusterIconFn}
                maxClusterRadius={notch.maxClusterRadius}
                disableClusteringAtZoom={notch.disableClusteringAtZoom}
                spiderfyOnMaxZoom
                spiderfyDistanceMultiplier={isMobile ? 2 : 1}
                chunkedLoading
              >
                {pins.map((p) => (
                  // `lensPin` rides as a custom Leaflet option SET AT CONSTRUCTION
                  // (react-leaflet forwards all non-`position` props into `new L.Marker(pos,
                  // options)`), so the cluster `iconCreateFunction` can read `m.options.lensPin`
                  // to build the donut from every child pin. NOTE: do NOT switch this to
                  // `eventHandlers={{ add }}` — for a marker that clusters on first render,
                  // leaflet.markercluster never adds it to the map, so its `add` event never
                  // fires and the option stays undefined. Construction-time options never
                  // re-apply on prop change either, so the option would go STALE after a data
                  // refresh — the MarkerClusterGroup `key` above remounts the whole group to
                  // rebuild markers with fresh pins. Verified on react-leaflet-cluster@4.1.3.
                  <Marker
                    key={p.id}
                    position={[p.lat, p.lng]}
                    icon={lens.markerIcon(p, isMobile, dotMode)}
                    opacity={p.faded ? 0.35 : 1}
                    {...({ lensPin: p } as any)}
                    eventHandlers={isMobile ? {
                      click: () => selectPin(p),
                      contextmenu: (e) => {
                        // Long-press on touch fires contextmenu; suppress the OS menu and peek.
                        ;(e as { originalEvent?: Event }).originalEvent?.preventDefault?.()
                        showPeek(pinTooltipText(p))
                      },
                    } : undefined}
                  >
                    {!isMobile && (
                      <>
                        {showLabels ? (
                          // Distinct keys force React to unmount/remount the Tooltip when
                          // showLabels toggles. react-leaflet creates the Leaflet tooltip
                          // once (immutable element — no prop-update path), so without the
                          // key swap the `permanent` flag wouldn't change after first render
                          // and a mode-cycle (or an 'auto' zoom-threshold cross) would silently
                          // keep the original tooltip — forcing a bind/unbind via the key fixes it.
                          <Tooltip key="perm" permanent direction="top" offset={[0, -34]} opacity={1} className="det-map-label">
                            {pinLabelText(p)}
                          </Tooltip>
                        ) : (
                          <Tooltip key="hover" direction="top" offset={[0, -34]} opacity={1}>
                            {pinTooltipText(p)}
                          </Tooltip>
                        )}
                        <Popup>
                          {lens.renderBody(p, {
                            openCommandCenter: () => { mapRef.current?.closePopup(); setFullscreen(false); onOpenDrawer(p) },
                            closePopup: () => mapRef.current?.closePopup(),
                            proximity: proximityFor(p),
                          })}
                        </Popup>
                      </>
                    )}
                  </Marker>
                ))}
              </MarkerClusterGroup>
            </>
          )
        ) : (
          <HeatLayer pins={pins.map((p) => ({ id: p.id, lat: p.lat, lng: p.lng }))} valueById={heatValueById ?? {}} />
        )}
        {userLoc && <Marker position={userLoc} icon={USER_LOCATION_ICON} />}
        {radiusOrigin && (
          <>
            <Circle center={radiusOrigin} radius={radiusKm * 1000} pathOptions={{ color: '#2563eb', weight: 1, fillOpacity: 0.06 }} />
            <Marker position={radiusOrigin} icon={USER_LOCATION_ICON} />
          </>
        )}
      </MapContainer>
      <div className="absolute top-3 left-3 z-[1000]">
        <MapSearchBox pins={pins} onPick={flyToPin} inputRef={searchRef} />
      </div>
      <div className="absolute top-3 right-3 z-[1000] flex flex-col items-end gap-2">
        <DensityControl value={densityIdx} onChange={onDensityChange} />
        <button
          type="button"
          onClick={() => setFullscreen((v) => !v)}
          data-testid="map-fullscreen-toggle"
          aria-label={fullscreen ? 'Exit full screen' : 'Full screen'}
          aria-pressed={fullscreen}
          className={cn(TAP_ICON_MD, 'h-11 w-11 inline-flex items-center justify-center rounded-lg border border-gray-300 bg-white shadow-sm text-gray-700 hover:bg-gray-50')}
        >
          {fullscreen ? (
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 9 4 4M9 9V4M9 9H4M15 9l5-5M15 9V4M15 9h5M9 15l-5 5M9 15v5M9 15H4M15 15l5 5M15 15v5M15 15h5"/></svg>
          ) : (
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>
          )}
        </button>
        <button
          type="button"
          onClick={locateMe}
          data-testid="map-locate-me"
          aria-label="Center on my location"
          className={cn(TAP_ICON_MD, 'h-11 w-11 inline-flex items-center justify-center rounded-lg border border-gray-300 bg-white shadow-sm text-gray-700 hover:bg-gray-50')}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="12" cy="12" r="7"/><line x1="12" y1="1" x2="12" y2="4"/><line x1="12" y1="20" x2="12" y2="23"/><line x1="1" y1="12" x2="4" y2="12"/><line x1="20" y1="12" x2="23" y2="12"/></svg>
        </button>
        <button
          type="button"
          onClick={fitAll}
          data-testid="map-fit-all"
          aria-label="Fit all sites"
          title="Fit all sites"
          className={cn(TAP_ICON_MD, 'h-11 w-11 inline-flex items-center justify-center rounded-lg border border-gray-300 bg-white shadow-sm text-gray-700 hover:bg-gray-50')}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 8V5a2 2 0 0 1 2-2h3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M21 16v3a2 2 0 0 1-2 2h-3"/><circle cx="12" cy="12" r="2.5"/></svg>
        </button>
        <button
          type="button"
          onClick={cycleLabelMode}
          data-testid="map-label-mode"
          aria-label={`Site labels: ${labelMode}`}
          title={`Site labels: ${labelMode} (click to change)`}
          aria-pressed={labelMode !== 'off'}
          className={cn(TAP_ICON_MD, 'h-11 w-11 inline-flex items-center justify-center rounded-lg border border-gray-300 bg-white shadow-sm text-[10px] font-semibold uppercase text-gray-700 hover:bg-gray-50')}
        >
          {labelMode === 'auto' ? 'A' : labelMode === 'on' ? 'On' : 'Off'}
        </button>
      </div>
      {radiusOrigin && radiusResult && (
        <div className="absolute bottom-16 left-3 z-[1000] w-56 rounded-lg border border-gray-200 bg-white/95 shadow p-2 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-medium">{radiusResult.sites.length} sites · {radiusResult.guards} on duty</span>
            <button type="button" onClick={() => setRadiusOrigin(null)} aria-label="Clear radius" className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center text-gray-400')}>✕</button>
          </div>
          <div className="mt-1 flex gap-1">
            {[1, 3, 5, 10].map((k) => (
              <button key={k} type="button" onClick={() => setRadiusKm(k)}
                className={cn(TAP_MD, `inline-flex items-center rounded px-1.5 py-0.5 ${radiusKm === k ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700'}`)}>{k}km</button>
            ))}
          </div>
          <ul className="mt-1 max-h-28 overflow-auto">
            {radiusResult.sites.slice(0, 12).map((s) => (
              <li key={s.id} className="flex justify-between gap-2"><span className="truncate">{s.name}</span><span className="tabular-nums text-gray-500">{s.km.toFixed(1)}km</span></li>
            ))}
          </ul>
        </div>
      )}
      {legendSlot ?? <MapLegend className="absolute bottom-3 left-3 z-[1000]" />}
      {/* geo banner sits at top-16 on phones: centred at top-3 it would slide
          under the density card (top-right, ~168px wide) on a 390px viewport */}
      {geoMsg && (
        <div className="absolute top-16 sm:top-3 left-1/2 -translate-x-1/2 z-[1000] rounded-md bg-amber-50 border border-amber-200 px-3 py-1.5 text-xs text-amber-800 shadow-sm" role="status">
          {geoMsg}
          <button type="button" onClick={() => setGeoMsg(null)} className={cn(TAP_MD, 'ml-2 inline-flex items-center underline')}>Dismiss</button>
        </div>
      )}
      {peek && (
        <div className="absolute top-16 sm:top-3 left-1/2 -translate-x-1/2 z-[1000] rounded-md bg-gray-900/90 px-3 py-1.5 text-xs font-medium text-white shadow-sm" role="status" data-testid="map-peek">
          {peek}
        </div>
      )}
      </div>
      <MapBottomSheet open={!!selectedPin} onClose={() => setSelectedPin(null)}>
        {selectedPin && lens.renderBody(selectedPin, {
          openCommandCenter: () => { const p = selectedPin; setSelectedPin(null); setFullscreen(false); onOpenDrawer(p) },
          closePopup: () => setSelectedPin(null),
          proximity: proximityFor(selectedPin),
        })}
      </MapBottomSheet>
    </div>
  )
}
export default DetachmentMap
