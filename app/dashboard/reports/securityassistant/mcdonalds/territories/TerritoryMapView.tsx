'use client'

// Leaflet view of the territory model (lib/sa-territories/view.ts). Store pins are CircleMarkers on Leaflet's
// default SVG renderer (a few hundred stores is fine), so each pin is a clickable DOM <path> (classes
// territory-pin-path and territory-pin-<store id>) that opens its popup. Each pin is also mirrored in a hidden
// list with data attributes for tests. SA homes are real DOM markers. The camera frames once per filter / focus change, never when the
// legend or a checkbox toggles.
//
// Proposed mode (admin editor): pass `onPinClick`. A pin then opens the page's reassign card instead of a Leaflet popup, its
// SVG path becomes keyboard-reachable (tabindex, role=button, Enter / Space), and a store the open proposal moves gets a
// ring plus an arrow glyph in its new SA's colour. The pin path carries data-pin-id so the page can return focus to it.
import 'leaflet/dist/leaflet.css'
import L from 'leaflet'
import { useEffect, useRef } from 'react'
import { CircleMarker, MapContainer, Marker, Polygon, Polyline, Popup, useMap } from 'react-leaflet'
import BasemapTileLayer from '@/components/maps/BasemapTileLayer'
import { BASEMAP_MIN_ZOOM, PH_MAX_BOUNDS } from '@/lib/basemap'
import { NEEDS_REVIEW_COLOR } from '@/lib/sa-territories/palette'
import { framingPoints, type MapHome, type MapPin, type TerritoryMapModel } from '@/lib/sa-territories/view'

export interface TerritoryMapProps {
  model: TerritoryMapModel
  /** Changes when the region / group filter or the focused SA changes; the camera re-frames on it. */
  fitKey: string
  focusKey: string | null
  /** Proposed mode: called with a store id when its pin is clicked (or activated by keyboard). */
  onPinClick?: (storeId: string) => void
}

const PH_CENTER: [number, number] = [12.8, 121.8]

function FitToModel({ model, focusKey, fitKey }: TerritoryMapProps) {
  const map = useMap()
  const latest = useRef({ model, focusKey })
  latest.current = { model, focusKey }
  useEffect(() => {
    const pts = framingPoints(latest.current.model, latest.current.focusKey)
    if (pts.length === 0) {
      map.setView(PH_CENTER, 6)
      return
    }
    map.fitBounds(L.latLngBounds(pts), { padding: [32, 32], maxZoom: 13 })
  }, [map, fitKey])
  return null
}

// Built from DOM nodes (not an HTML string) so an SA's name can never inject markup.
function homeIcon(home: MapHome): L.DivIcon {
  const wrap = document.createElement('div')
  wrap.style.cssText = 'display:flex;align-items:center;gap:4px;white-space:nowrap;'
  wrap.style.opacity = home.faded ? '0.35' : '1'
  const square = document.createElement('span')
  square.setAttribute('data-testid', 'territory-home')
  square.setAttribute('data-sa-id', home.key)
  square.setAttribute('data-approximate', String(home.approximate))
  // flex-shrink:0 — the icon box is 14 px wide, so a long label would squeeze the square to a bar.
  square.style.cssText = `display:block;flex-shrink:0;width:14px;height:14px;background:${home.color};border:2px ${
    home.approximate ? 'dashed' : 'solid'
  } #111827;`
  const label = document.createElement('span')
  label.textContent = `${home.name}${home.approximate ? ' (approx.)' : ''}`
  label.style.cssText =
    'font:600 11px/1 system-ui,sans-serif;color:#111827;background:rgba(255,255,255,.85);padding:1px 3px;border-radius:2px;'
  wrap.append(square, label)
  return L.divIcon({ className: '', html: wrap, iconSize: [14, 14], iconAnchor: [7, 7] })
}

// A small arrow beside a moved store, built from DOM nodes like the home icon.
function movedIcon(pin: MapPin): L.DivIcon {
  const arrow = document.createElement('span')
  arrow.setAttribute('data-testid', 'territory-moved-arrow')
  arrow.setAttribute('data-store-id', pin.id)
  arrow.textContent = '➜'
  arrow.style.cssText = `display:block;font:700 16px/1 system-ui,sans-serif;color:${pin.color};text-shadow:0 0 2px #fff,0 0 2px #fff,0 0 2px #fff;`
  return L.divIcon({ className: '', html: arrow, iconSize: [16, 16], iconAnchor: [-6, 20] })
}

function PinPopup({ pin }: { pin: MapPin }) {
  return (
    <div className="text-xs">
      <p className="font-semibold">{pin.name}</p>
      {pin.storeCode ? <p className="text-gray-600">Code {pin.storeCode}</p> : null}
      <p>{pin.saName ? `SA: ${pin.saName}` : pin.key === 'needs_review' ? 'Needs review' : 'No SA assigned'}</p>
      {pin.needsReview && pin.needsReviewReason ? <p className="text-gray-600">{pin.needsReviewReason}</p> : null}
      {pin.km !== null ? (
        <p>
          {pin.km.toFixed(1)} km from home{' '}
          <span className="text-gray-500">(straight-line, not road distance)</span>
        </p>
      ) : null}
    </div>
  )
}

/** Marks the pin's SVG path for the page (data-pin-id) and, in the editor, makes it a keyboard-reachable button. */
function decoratePin(
  layer: L.CircleMarker,
  pin: MapPin,
  interactive: boolean,
  clickRef: { current: ((storeId: string) => void) | undefined },
): void {
  const el = layer.getElement()
  if (!el) return
  el.setAttribute('data-pin-id', pin.id)
  if (!interactive) return
  el.setAttribute('tabindex', '0')
  el.setAttribute('role', 'button')
  el.setAttribute('aria-label', `Reassign ${pin.name}`)
  el.addEventListener('keydown', (ev) => {
    const key = (ev as KeyboardEvent).key
    if (key !== 'Enter' && key !== ' ') return
    ev.preventDefault()
    clickRef.current?.(pin.id)
  })
}

export default function TerritoryMapView(props: TerritoryMapProps) {
  const { model, onPinClick } = props
  const interactive = onPinClick !== undefined
  const clickRef = useRef(onPinClick)
  clickRef.current = onPinClick
  return (
    <div className="relative h-full w-full" data-testid="territory-map">
      <MapContainer
        center={PH_CENTER}
        zoom={6}
        minZoom={BASEMAP_MIN_ZOOM}
        maxBounds={PH_MAX_BOUNDS}
        scrollWheelZoom
        style={{ height: '100%', width: '100%' }}
      >
        <BasemapTileLayer />
        <FitToModel {...props} />
        {model.polygons.map((p) => (
          <Polygon
            key={`poly-${p.key}`}
            positions={p.points}
            pathOptions={{ color: p.color, weight: 1.5, fillColor: p.color, fillOpacity: p.faded ? 0.04 : 0.14, opacity: p.faded ? 0.3 : 0.8 }}
          />
        ))}
        {model.lines.map((l) => (
          <Polyline
            key={`line-${l.key}`}
            positions={[l.from, l.to]}
            pathOptions={{ color: l.color, weight: 1, opacity: l.faded ? 0.12 : 0.5 }}
          />
        ))}
        {model.pins
          .filter((p) => p.moved)
          .map((pin) => (
            <CircleMarker
              key={`ring-${pin.id}`}
              center={pin.position}
              radius={12}
              interactive={false}
              pathOptions={{ color: pin.color, weight: 3, fill: false, opacity: pin.faded ? 0.3 : 0.95 }}
            />
          ))}
        {model.pins.map((pin) => (
          <CircleMarker
            // The mode is part of the key: Leaflet creates the path once, so switching the editor on or off re-creates it.
            key={`${pin.id}:${interactive ? 'edit' : 'view'}`}
            center={pin.position}
            radius={7}
            // A direct prop, NOT in pathOptions: Leaflet reads className only when it creates the SVG path, before react-leaflet
            // applies pathOptions (setStyle), so a className inside pathOptions never reaches the DOM.
            className={`territory-pin-path territory-pin-${pin.id}`}
            pathOptions={{
              fillColor: pin.color,
              fillOpacity: pin.faded ? 0.25 : 0.9,
              color: pin.needsReview ? NEEDS_REVIEW_COLOR : '#ffffff',
              weight: pin.needsReview ? 2.5 : 1,
              dashArray: pin.needsReview ? '3 3' : undefined,
              opacity: pin.faded ? 0.4 : 1,
            }}
            eventHandlers={{
              add: (e) => decoratePin(e.target as L.CircleMarker, pin, interactive, clickRef),
              ...(interactive ? { click: () => clickRef.current?.(pin.id) } : {}),
            }}
          >
            {interactive ? null : (
              <Popup>
                <PinPopup pin={pin} />
              </Popup>
            )}
          </CircleMarker>
        ))}
        {model.pins
          .filter((p) => p.moved)
          .map((pin) => (
            <Marker key={`moved-${pin.id}`} position={pin.position} icon={movedIcon(pin)} interactive={false} keyboard={false} />
          ))}
        {model.homes.map((h) => (
          <Marker key={`home-${h.key}`} position={h.position} icon={homeIcon(h)} zIndexOffset={1000}>
            <Popup>
              <p className="text-xs font-semibold">{h.name}&apos;s home{h.approximate ? ' (approximate)' : ''}</p>
            </Popup>
          </Marker>
        ))}
      </MapContainer>
      <ul hidden data-testid="territory-pin-list" aria-label="Mapped stores">
        {model.pins.map((pin) => (
          <li
            key={pin.id}
            data-testid="territory-pin"
            data-store-id={pin.id}
            data-sa-key={pin.key}
            data-color={pin.color}
            data-needs-review={String(pin.needsReview)}
            data-moved={String(pin.moved)}
          >
            {pin.name}
          </li>
        ))}
      </ul>
    </div>
  )
}
