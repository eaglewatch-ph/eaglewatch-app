import { describe, it, expect } from 'vitest'
import {
  coarsenCoord,
  aggregatePublicCities,
  publicConsentedClients,
  buildPublicMapPayload,
  type PublicSitePin,
} from '@/lib/showcase/aggregate'

// Minimal site pins. lat/lng are deliberately high-precision so we can prove
// the published city centroid never equals a raw site coordinate.
const PINS: PublicSitePin[] = [
  { city: 'Quezon City', area: 'NCR', lat: 14.651234, lng: 121.051234, clientId: 'c1', clientName: 'Consented Co' },
  { city: 'Quezon City', area: 'NCR', lat: 14.659876, lng: 121.049876, clientId: 'c2', clientName: 'Hidden Co' },
  { city: 'Cebu City',   area: 'Visayas', lat: 10.317000, lng: 123.891000, clientId: 'c1', clientName: 'Consented Co' },
]
const CONSENTED = new Set(['c1']) // only c1 has logo_public

describe('coarsenCoord', () => {
  it('rounds to GLOW_COORD_DP (2) decimal places', () => {
    expect(coarsenCoord(14.651234)).toBe(14.65)
    expect(coarsenCoord(121.049876)).toBe(121.05)
  })
})

describe('aggregatePublicCities', () => {
  const cities = aggregatePublicCities(PINS, CONSENTED)

  it('one row per city with siteCount', () => {
    expect(cities).toHaveLength(2)
    expect(cities.find((c) => c.city === 'Quezon City')!.siteCount).toBe(2)
    expect(cities.find((c) => c.city === 'Cebu City')!.siteCount).toBe(1)
  })

  it('publishes a coarsened centroid, never a raw site coordinate', () => {
    const allRawCoords = PINS.flatMap((p) => [p.lat, p.lng])
    for (const c of cities) {
      expect(allRawCoords).not.toContain(c.lat)
      expect(allRawCoords).not.toContain(c.lng)
      expect(c.lat).toBe(coarsenCoord(c.lat))
    }
  })

  it('only lists consented client names per city (logo_public gate)', () => {
    const qc = cities.find((c) => c.city === 'Quezon City')!
    expect(qc.clients).toEqual(['Consented Co']) // Hidden Co (c2) stripped
  })

  it('emits no leaked per-site fields', () => {
    const json = JSON.stringify(cities)
    for (const banned of ['contactNumber', 'dcName', 'dcContact', 'health', 'onDuty', 'authorized', '14.651234', '"name"']) {
      expect(json).not.toContain(banned)
    }
  })
})

describe('publicConsentedClients', () => {
  it('extracts the partner year and keeps logo/name only', () => {
    const out = publicConsentedClients([
      { id: 'c1', name: 'Consented Co', logoUrl: 'https://x/logo.png', partnerSince: '2003-04-01', sectors: [] },
    ])
    expect(out).toEqual([{ name: 'Consented Co', logoUrl: 'https://x/logo.png', partnerSince: '2003', sectors: [] }])
  })

  it('publicConsentedClients carries sectors', () => {
    const out = publicConsentedClients([
      { id: 'c1', name: 'Acme', logoUrl: null, partnerSince: null, sectors: ['Retail', 'Commercial'] },
    ])
    expect(out[0].sectors).toEqual(['Retail', 'Commercial'])
  })
})

describe('aggregatePublicCities — proximity clustering', () => {
  it('merges nearby sites whose city labels disagree (e.g. Libis vs Eastwood)', () => {
    const near: PublicSitePin[] = [
      { city: 'Libis',    area: 'NCR', lat: 14.6084, lng: 121.0811, clientId: 'c1', clientName: 'Consented Co' },
      { city: 'Eastwood', area: 'NCR', lat: 14.6106, lng: 121.0799, clientId: 'c2', clientName: 'Hidden Co' },
      { city: 'Quezon',   area: 'NCR', lat: 14.6101, lng: 121.0811, clientId: 'c1', clientName: 'Consented Co' },
    ]
    const out = aggregatePublicCities(near, new Set(['c1']))
    expect(out).toHaveLength(1)               // all within ~2.5km → one cluster
    expect(out[0].siteCount).toBe(3)
    expect(out[0].clients).toEqual(['Consented Co']) // c2 not consented → stripped
  })
  it('keeps far-apart sites in separate clusters', () => {
    const far: PublicSitePin[] = [
      { city: 'Makati',      area: 'NCR',     lat: 14.5547, lng: 121.0244, clientId: 'c1', clientName: 'A' },
      { city: 'Quezon City', area: 'NCR',     lat: 14.6760, lng: 121.0437, clientId: 'c1', clientName: 'A' },
    ]
    expect(aggregatePublicCities(far, new Set()).length).toBe(2)
  })
  it('breaks label ties by the site closest to the cluster centroid (not alphabetical)', () => {
    // 2-2 tie between "Zeta" and "Alpha". Zeta's nearest site sits closest to the
    // cluster centroid, so it must win even though "Alpha" is alphabetically first.
    const pins: PublicSitePin[] = [
      { city: 'Zeta',  area: 'NCR', lat: 14.6140, lng: 121.0830, clientId: null, clientName: null },
      { city: 'Zeta',  area: 'NCR', lat: 14.6000, lng: 121.0750, clientId: null, clientName: null },
      { city: 'Alpha', area: 'NCR', lat: 14.6250, lng: 121.0900, clientId: null, clientName: null },
      { city: 'Alpha', area: 'NCR', lat: 14.6260, lng: 121.0910, clientId: null, clientName: null },
    ]
    const out = aggregatePublicCities(pins, new Set())
    expect(out).toHaveLength(1)        // all within ~2.5km → one cluster
    expect(out[0].siteCount).toBe(4)
    expect(out[0].city).toBe('Zeta')   // proximity tie-break beats alphabetical 'Alpha'
  })
})

describe('aggregatePublicCities — district labels', () => {
  it('labels a cluster "<neighborhood>, <city>" when both are present', () => {
    const pins: PublicSitePin[] = [
      { city: 'Cubao',       area: 'NCR', lat: 14.6220, lng: 121.0535, clientId: null, clientName: null },
      { city: 'Cubao',       area: 'NCR', lat: 14.6221, lng: 121.0536, clientId: null, clientName: null },
      { city: 'Quezon City', area: 'NCR', lat: 14.6225, lng: 121.0540, clientId: null, clientName: null },
    ]
    const out = aggregatePublicCities(pins, new Set())
    expect(out).toHaveLength(1)
    expect(out[0].city).toBe('Cubao, Quezon City')
  })
  it('infers the parent city for a district-only cluster', () => {
    const pins: PublicSitePin[] = [
      { city: 'Libis', area: 'NCR', lat: 14.6084, lng: 121.0811, clientId: null, clientName: null },
      { city: 'Libis', area: 'NCR', lat: 14.6090, lng: 121.0805, clientId: null, clientName: null },
    ]
    const out = aggregatePublicCities(pins, new Set())
    expect(out[0].city).toBe('Libis, Quezon City')
  })
  it('trusts the parent LGU of a known neighborhood over a conflicting boundary city', () => {
    // A real San Juan site sitting beside Cubao sites must NOT produce the
    // geographically impossible "Cubao, San Juan" — Cubao is in Quezon City.
    const pins: PublicSitePin[] = [
      { city: 'Cubao',    area: 'NCR', lat: 14.6120, lng: 121.0300, clientId: null, clientName: null },
      { city: 'Cubao',    area: 'NCR', lat: 14.6130, lng: 121.0310, clientId: null, clientName: null },
      { city: 'San Juan', area: 'NCR', lat: 14.6110, lng: 121.0290, clientId: null, clientName: null },
    ]
    const out = aggregatePublicCities(pins, new Set())
    expect(out).toHaveLength(1)
    expect(out[0].city).toBe('Cubao, Quezon City')
  })
})

describe('aggregatePublicCities — same-label glow merge', () => {
  it('collapses two same-label glows split across the cluster radius into one', () => {
    // Cubao sites spilling ~3.8 km apart form two clusters (> CLUSTER_RADIUS_KM)
    // that both label "Cubao, Quezon City"; the second pass (<= MERGE_SAME_LABEL_KM)
    // merges them into a single glow with the combined site count.
    const pins: PublicSitePin[] = [
      { city: 'Cubao', area: 'NCR', lat: 14.6300, lng: 121.0200, clientId: null, clientName: null },
      { city: 'Cubao', area: 'NCR', lat: 14.6310, lng: 121.0210, clientId: null, clientName: null },
      { city: 'Cubao', area: 'NCR', lat: 14.6300, lng: 121.0550, clientId: null, clientName: null },
      { city: 'Cubao', area: 'NCR', lat: 14.6310, lng: 121.0560, clientId: null, clientName: null },
    ]
    const out = aggregatePublicCities(pins, new Set())
    expect(out).toHaveLength(1)
    expect(out[0].city).toBe('Cubao, Quezon City')
    expect(out[0].siteCount).toBe(4)
  })
  it('keeps same-label glows beyond the merge radius separate', () => {
    // Two "Taytay" clusters ~7.5 km apart: separate clusters AND beyond
    // MERGE_SAME_LABEL_KM, so they stay as two distinct glows.
    const pins: PublicSitePin[] = [
      { city: 'Taytay', area: 'Luzon', lat: 14.5600, lng: 121.1300, clientId: null, clientName: null },
      { city: 'Taytay', area: 'Luzon', lat: 14.5610, lng: 121.1310, clientId: null, clientName: null },
      { city: 'Taytay', area: 'Luzon', lat: 14.5600, lng: 121.2000, clientId: null, clientName: null },
      { city: 'Taytay', area: 'Luzon', lat: 14.5610, lng: 121.2010, clientId: null, clientName: null },
    ]
    expect(aggregatePublicCities(pins, new Set())).toHaveLength(2)
  })
})

describe('buildPublicMapPayload', () => {
  it('assembles the stable contract with no leaked fields', () => {
    const payload = buildPublicMapPayload({
      pins: PINS, // 3 geocoded → glows
      // ALL active detachments drive the stats — including one that is NOT geocoded
      // (Davao, client c3): it counts toward sites/cities/clients but has no glow.
      activeSites: [
        ...PINS.map((p) => ({ city: p.city, clientId: p.clientId })),
        { city: 'Davao City', clientId: 'c3' },
      ],
      consentedClients: [{ id: 'c1', name: 'Consented Co', logoUrl: null, partnerSince: '2003-04-01', sectors: [] }],
      guardsDeployed: 1200,
      updatedAt: '2026-06-15T08:00:00.000Z',
    })
    // Only the 2 geocoded cities render as glows; the Davao site is unplotted.
    expect(payload.cities).toHaveLength(2)
    // Stats span the whole active operation: 4 sites, 3 cities, 3 distinct clients
    // (c1, c2, c3). stats.clients is the headline "client count" (spec §4), NOT the
    // consented-overlay subset.
    expect(payload.stats).toEqual({ sites: 4, cities: 3, guardsDeployed: 1200, clients: 3 })
    expect(payload.updatedAt).toBe('2026-06-15T08:00:00.000Z')
    expect(JSON.stringify(payload)).not.toMatch(/14\.651234|dcName|onDuty|"health"/)
  })
})
