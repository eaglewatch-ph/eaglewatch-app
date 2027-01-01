// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import type { TerritoryMapModel } from '@/lib/sa-territories/view'
import TerritoryMapView from './TerritoryMapView'

// The basemap fetches tiles; irrelevant here (and CI has no guaranteed network).
vi.mock('@/components/maps/BasemapTileLayer', () => ({ default: () => null }))

// Real Leaflet + react-leaflet on purpose: the e2e specs find a pin by the class `territory-pin-<store id>` on its SVG path.
// Leaflet applies `options.className` only when the path is first created, and react-leaflet applies `pathOptions` AFTER
// that (via setStyle), so the class must be a direct prop of <CircleMarker>, never inside `pathOptions`.
const STORE_ID = 'e2e0de70-0000-4000-8000-0000000000b2'
const model: TerritoryMapModel = {
  pins: [
    {
      id: STORE_ID, name: 'E2E Terr Luzon 2', storeCode: 'E2E-TERR-B2', position: [15.145, 120.5887], key: 'sa-1',
      saName: 'E2E Terr SA Luzon', color: '#c11f1f', needsReview: false, needsReviewReason: null, km: 36.8, faded: false, moved: false, movedFrom: null,
    },
  ],
  homes: [],
  polygons: [],
  lines: [],
}

describe('TerritoryMapView', () => {
  afterEach(cleanup)

  it('puts the territory-pin classes on each pin\'s SVG path (the hook the e2e specs click)', () => {
    const { container } = render(<TerritoryMapView model={model} fitKey="all" focusKey={null} />)
    const path = container.querySelector(`path.territory-pin-${STORE_ID}`)
    expect(path).not.toBeNull()
    expect(path?.classList.contains('territory-pin-path')).toBe(true)
    // Still styled from pathOptions.
    expect(path?.getAttribute('fill')).toBe('#c11f1f')
  })

  it('marks every pin path with data-pin-id and keeps it out of the tab order until the editor is on', () => {
    const { container } = render(<TerritoryMapView model={model} fitKey="all" focusKey={null} />)
    const path = container.querySelector(`path.territory-pin-${STORE_ID}`)
    expect(path?.getAttribute('data-pin-id')).toBe(STORE_ID)
    expect(path?.getAttribute('tabindex')).toBeNull()
    expect(container.querySelector('[data-testid="territory-moved-arrow"]')).toBeNull()
  })

  it('keeps the home square 14 px wide beside a long SA name (a flex item in the 14 px icon box would shrink to a bar)', () => {
    const home = { key: 'sa-1', name: 'E2E Terr SA With A Very Long Family Name', position: [15.1, 120.6] as [number, number], approximate: true, color: '#c11f1f', faded: false }
    const { container } = render(<TerritoryMapView model={{ ...model, homes: [home] }} fitKey="all" focusKey={null} />)
    const square = container.querySelector<HTMLElement>('[data-testid="territory-home"]')
    expect(square?.style.flexShrink).toBe('0')
  })

  describe('editor (onPinClick)', () => {
    const moved: TerritoryMapModel = { ...model, pins: [{ ...model.pins[0], moved: true, movedFrom: 'Ana Reyes' }] }

    it('makes the pin a keyboard-reachable button that reports clicks and Enter / Space', () => {
      const onPinClick = vi.fn()
      const { container } = render(<TerritoryMapView model={model} fitKey="all" focusKey={null} onPinClick={onPinClick} />)
      const path = container.querySelector(`path.territory-pin-${STORE_ID}`) as SVGPathElement
      expect(path.getAttribute('tabindex')).toBe('0')
      expect(path.getAttribute('role')).toBe('button')
      expect(path.getAttribute('aria-label')).toBe('Reassign E2E Terr Luzon 2')
      fireEvent.click(path)
      expect(onPinClick).toHaveBeenCalledWith(STORE_ID)
      fireEvent.keyDown(path, { key: 'Enter' })
      fireEvent.keyDown(path, { key: ' ' })
      fireEvent.keyDown(path, { key: 'a' })
      expect(onPinClick).toHaveBeenCalledTimes(3)
    })

    it('draws no Leaflet popup for a pin while editing', () => {
      const { container } = render(<TerritoryMapView model={model} fitKey="all" focusKey={null} onPinClick={() => {}} />)
      fireEvent.click(container.querySelector(`path.territory-pin-${STORE_ID}`) as SVGPathElement)
      expect(container.querySelector('.leaflet-popup')).toBeNull()
    })

    it('puts a ring and an arrow glyph on a moved store, and only on that store', () => {
      const { container } = render(<TerritoryMapView model={moved} fitKey="all" focusKey={null} onPinClick={() => {}} />)
      expect(container.querySelectorAll('.leaflet-overlay-pane path').length).toBe(2) // the pin and its ring
      const arrow = container.querySelector('[data-testid="territory-moved-arrow"]')
      expect(arrow?.getAttribute('data-store-id')).toBe(STORE_ID)
      expect(arrow?.textContent).toBe('➜')
      expect(container.querySelector('li[data-store-id]')?.getAttribute('data-moved')).toBe('true')
      cleanup()
      const plain = render(<TerritoryMapView model={model} fitKey="all" focusKey={null} onPinClick={() => {}} />)
      expect(plain.container.querySelectorAll('.leaflet-overlay-pane path').length).toBe(1)
    })
  })
})
