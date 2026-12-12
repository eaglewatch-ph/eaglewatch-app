import { describe, it, expect } from 'vitest'
import { sitesWithinRadius, nearestSites, sitesBySupervisor, geoSiteOfPin, type GeoSite } from './proximity'
import { toPinRecord, lensCoverage, type MapRow } from '@/app/dashboard/admin/clients/detachments/map/pin-record'
import type { LensPin } from './types'

const makati: GeoSite = { id: 'o', name: 'Origin', lat: 14.5547, lng: 121.0244, onDuty: 0 }
const sites: GeoSite[] = [
  { id: 'a', name: 'Near', lat: 14.5560, lng: 121.0250, onDuty: 10, dcEmployeeId: 'sup1' },
  { id: 'b', name: 'Mid',  lat: 14.5900, lng: 121.0500, onDuty: 5,  dcEmployeeId: 'sup1' },
  { id: 'c', name: 'Far',  lat: 14.9000, lng: 121.3000, onDuty: 3,  dcEmployeeId: 'sup2' },
]

describe('sitesWithinRadius', () => {
  it('returns sites within the radius (sorted by distance) and sums on-duty guards', () => {
    const res = sitesWithinRadius({ lat: makati.lat, lng: makati.lng }, sites, 6)
    expect(res.sites.map((s) => s.id)).toEqual(['a', 'b']) // c is far
    expect(res.sites[0].km).toBeLessThan(res.sites[1].km)
    expect(res.guards).toBe(15) // 10 + 5
  })
  it('returns empty + 0 guards when nothing is in range', () => {
    const res = sitesWithinRadius({ lat: makati.lat, lng: makati.lng }, sites, 0.01)
    expect(res.sites).toEqual([])
    expect(res.guards).toBe(0)
  })
})

describe('nearestSites', () => {
  it('returns the n nearest OTHER sites with km + minutes, excluding the focus id', () => {
    const near = nearestSites({ ...makati, id: 'a' }, sites, 2)
    expect(near.map((s) => s.id)).not.toContain('a')
    expect(near.length).toBe(2)
    expect(near[0].km).toBeLessThanOrEqual(near[1].km)
    expect(typeof near[0].minutes === 'number' || near[0].minutes === null).toBe(true)
  })
})

describe('sitesBySupervisor', () => {
  it('returns the focus supervisor\'s OTHER sites with distances', () => {
    const focus = { ...sites[0] } // sup1
    const others = sitesBySupervisor(focus, sites)
    expect(others.map((s) => s.id)).toEqual(['b']) // b shares sup1; a is the focus; c is sup2
  })
  it('returns [] when the focus has no supervisor id', () => {
    expect(sitesBySupervisor({ ...sites[0], dcEmployeeId: null }, sites)).toEqual([])
  })
})

describe('geoSiteOfPin — the radius "guards in radius" sum counts a pool once', () => {
  const row = (id: string, over: Partial<MapRow>): MapRow => ({
    id, name: id, status: 'operational', detachment_id: null, client_id: null, client_name: null, city: null, area: null,
    contact_number: null, latitude: 14.556, longitude: 121.025, geocode_precision: 'rooftop', geocode_source: null, geocode_stale: null,
    dc_name: null, dc_contact: null, dc_employee_id: null, health: 'green', authorized: 8, on_duty: 8, drift_reconciled_at: null,
    pooled_into_detachment_id: null, pooled_into_name: null, ...over,
  })
  // The slice of LensPin the geo mapping reads, built the way coverageRowToPin builds it.
  const lensPin = (r: MapRow): Pick<LensPin, 'id' | 'name' | 'lat' | 'lng' | 'coverage' | 'dcEmployeeId' | 'dcName'> => {
    const rec = toPinRecord(r)!
    return { id: rec.id, name: rec.name, lat: rec.lat, lng: rec.lng, coverage: lensCoverage(rec), dcEmployeeId: null, dcName: null }
  }
  it('a pooled sub adds no on-duty guards (its main row already carries the pool total)', () => {
    const geo = [
      lensPin(row('m', { health: 'green', on_duty: 8 })),
      lensPin(row('s', { health: 'pooled', authorized: 3, on_duty: 3, pooled_into_detachment_id: 'm' })),
    ].map(geoSiteOfPin)
    const res = sitesWithinRadius({ lat: 14.5547, lng: 121.0244 }, geo, 5)
    expect(res.sites.map((s) => s.id).sort()).toEqual(['m', 's']) // the sub is still a site in range
    expect(res.guards).toBe(8)
  })
})
