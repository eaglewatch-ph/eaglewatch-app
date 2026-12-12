import { describe, it, expect } from 'vitest'
import {
  DOC201_CHASE_ROUTES, DOC201_CLINIC_KEYS, DOC201_WALKIN_KEYS,
  CHASE_ROUTE_CUSTOM_KEY, chaseRouteOf, chaseRoutePartitionErrors, chaseRoutesFor, routeKeyForSelection,
} from './chase-routes'
import { DOC201_GRID_KEYS, DOC201_LESC_KEY, DOC201_MEDICAL_KEYS } from './expiry'
import { makeDocSelection, parseDocSelection, presetDocSelection } from './doc-selection'

describe('chase-route partition', () => {
  it('partitions DOC201_GRID_KEYS exactly — no key unrouted, none in two routes', () => {
    const { unrouted, duplicated } = chaseRoutePartitionErrors()
    expect(unrouted).toEqual([])
    expect(duplicated).toEqual([])
  })

  it('covers every grid key exactly once across the three routes', () => {
    const all = DOC201_CHASE_ROUTES.flatMap((r) => [...r.keys])
    expect(all).toHaveLength(DOC201_GRID_KEYS.length)
    expect([...all].sort()).toEqual([...DOC201_GRID_KEYS].sort())
  })

  it('keeps each route in canonical grid order', () => {
    for (const route of DOC201_CHASE_ROUTES) {
      const canonical = DOC201_GRID_KEYS.filter((k) => route.keys.includes(k))
      expect([...route.keys]).toEqual(canonical)
    }
  })

  it('routes the documented sets', () => {
    expect([...DOC201_WALKIN_KEYS]).toEqual(['nbi_clearance', 'barangay_clearance', 'police_clearance'])
    expect([...DOC201_CLINIC_KEYS]).toEqual(['neuro_psych', 'drug_test', 'medical_cert', 'chest_xray'])
    expect(chaseRouteOf(DOC201_LESC_KEY)).toBe('licence')
  })

  it('is a SUPERSET of the medical-officer pair, not the same set', () => {
    // DOC201_MEDICAL_KEYS is the two documents the medical officer owns; the
    // clinic ROUTE is the four a clinic issues. Conflating them would make the
    // history table's clinic toggle and the calendar's Medical-only chip claim
    // to count the same thing while counting different things.
    for (const k of DOC201_MEDICAL_KEYS) expect(DOC201_CLINIC_KEYS).toContain(k)
    expect(DOC201_CLINIC_KEYS.length).toBeGreaterThan(DOC201_MEDICAL_KEYS.length)
  })
})

describe('chaseRoutesFor', () => {
  it('returns all three routes unfiltered', () => {
    expect(chaseRoutesFor().map((r) => r.key)).toEqual(['walkin', 'clinic', 'licence'])
    expect(chaseRoutesFor(null).map((r) => r.key)).toEqual(['walkin', 'clinic', 'licence'])
  })

  it('narrows a route to the selected keys and drops emptied routes', () => {
    const routes = chaseRoutesFor(['medical_cert', 'chest_xray'])
    expect(routes.map((r) => r.key)).toEqual(['clinic'])
    expect([...routes[0].keys]).toEqual(['medical_cert', 'chest_xray'])
  })

  it('keeps the licence route on its own when only lesc is selected', () => {
    const routes = chaseRoutesFor([DOC201_LESC_KEY])
    expect(routes.map((r) => r.key)).toEqual(['licence'])
  })
})

describe('routeKeyForSelection', () => {
  it('maps each preset back to the chip that produced it', () => {
    // Round-trip: every chip's own selection must resolve back to that chip, or
    // a shared `?types=` link opens the page with the wrong filter lit up.
    expect(routeKeyForSelection(parseDocSelection(null))).toBe('all')
    expect(routeKeyForSelection(presetDocSelection(null))).toBe('all')
    expect(routeKeyForSelection(presetDocSelection(DOC201_MEDICAL_KEYS))).toBe('medical')
    for (const route of DOC201_CHASE_ROUTES) {
      expect(routeKeyForSelection(presetDocSelection(route.keys))).toBe(route.key)
    }
  })

  it('resolves an unrecognised selection to custom, never to All', () => {
    // A hand-picked set narrows the data; it must not light the All chip.
    expect(routeKeyForSelection(makeDocSelection(['nbi_clearance', 'drug_test'], false))).toBe(CHASE_ROUTE_CUSTOM_KEY)
    expect(routeKeyForSelection(makeDocSelection(['medical_cert'], false))).toBe('custom')
    // All eight grid documents but without other documents is a narrowing too.
    expect(routeKeyForSelection(makeDocSelection(DOC201_GRID_KEYS, false))).toBe('custom')
  })

  it('a preset plus other documents is custom (other widens the preset)', () => {
    expect(routeKeyForSelection(makeDocSelection(DOC201_MEDICAL_KEYS, true))).toBe('custom')
    expect(routeKeyForSelection(makeDocSelection(DOC201_CLINIC_KEYS, true))).toBe('custom')
  })

  it('does not confuse the clinic route with the medical-officer pair', () => {
    // The clinic route is four documents, the medical preset two — they are
    // separate chips and must not collapse onto each other.
    expect(routeKeyForSelection(presetDocSelection(DOC201_CLINIC_KEYS))).toBe('clinic')
    expect(routeKeyForSelection(presetDocSelection(DOC201_MEDICAL_KEYS))).toBe('medical')
  })
})
