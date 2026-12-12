// lib/showcase/aggregate.test.ts
import { describe, it, expect } from 'vitest'
import { clientAggregates, boundsForPins, railClients, cycleIndex, partnerYear, type ShowcaseClient } from './aggregate'
import type { PinRecord } from '@/app/dashboard/admin/clients/detachments/map/pin-record'

function pin(over: Partial<PinRecord>): PinRecord {
  return {
    id: 'd1', name: 'Site', status: 'operational', detachmentId: null, clientId: 'c1',
    clientName: 'Acme', city: null, area: null, contactNumber: null,
    lat: 14.6, lng: 121.0, approximate: false, precision: null, source: null,
    color: '#000', dcName: null, dcContact: null, dcEmployeeId: null, health: 'green', authorized: 4, onDuty: 3,
    pooledIntoId: null, pooledIntoName: null,
    ...over,
  }
}
const client = (id: string, name: string, partnerSince: string | null = null): ShowcaseClient =>
  ({ id, name, logoUrl: null, partnerSince, sectors: [] })

describe('clientAggregates', () => {
  it('sums sites + on-duty guards per client, skipping clientless pins', () => {
    const m = clientAggregates([
      pin({ id: 'a', clientId: 'c1', onDuty: 3 }),
      pin({ id: 'b', clientId: 'c1', onDuty: 2 }),
      pin({ id: 'c', clientId: 'c2', onDuty: 7 }),
      pin({ id: 'd', clientId: null }),
    ])
    expect(m.get('c1')).toEqual({ sites: 2, guards: 5 })
    expect(m.get('c2')).toEqual({ sites: 1, guards: 7 })
    expect(m.size).toBe(2)
  })
})

describe('clientAggregates — pooled subs', () => {
  it('counts a pooled sub as a site but not its on-duty guards (the main row already carries the pool total)', () => {
    const m = clientAggregates([
      pin({ id: 'm', clientId: 'c1', onDuty: 8, health: 'green' }),                                   // pool total: 8 incl. the sub's guards
      pin({ id: 's', clientId: 'c1', onDuty: 3, health: 'pooled', pooledIntoId: 'm', pooledIntoName: 'M' }),
    ])
    expect(m.get('c1')).toEqual({ sites: 2, guards: 8 })
  })
  it('a non-pooled pin with a stale pooledIntoId still counts its guards', () => {
    const m = clientAggregates([pin({ id: 'g', clientId: 'c1', onDuty: 4, health: 'green', pooledIntoId: 'old' })])
    expect(m.get('c1')).toEqual({ sites: 1, guards: 4 })
  })
})

describe('boundsForPins', () => {
  it('returns [w,s,e,n] of the pin set', () => {
    const b = boundsForPins([pin({ lng: 120.5, lat: 14.2 }), pin({ id: 'x', lng: 122.1, lat: 16.9 })])
    expect(b).toEqual([120.5, 14.2, 122.1, 16.9])
  })
  it('returns null for an empty set', () => {
    expect(boundsForPins([])).toBeNull()
  })
  it('handles a single pin (degenerate box)', () => {
    expect(boundsForPins([pin({})])).toEqual([121.0, 14.6, 121.0, 14.6])
  })
})

describe('railClients', () => {
  it('keeps only clients with mapped pins, ordered by guards desc then name', () => {
    const aggs = clientAggregates([
      pin({ clientId: 'c1', onDuty: 2 }),
      pin({ id: 'b', clientId: 'c2', onDuty: 9 }),
      pin({ id: 'c', clientId: 'c3', onDuty: 2 }),
    ])
    const rail = railClients(
      [client('c0', 'No Sites Inc'), client('c1', 'Zeta'), client('c2', 'Mid'), client('c3', 'Alpha')],
      aggs,
    )
    expect(rail.map((c) => c.id)).toEqual(['c2', 'c3', 'c1']) // 9 first; 2-vs-2 tie → Alpha before Zeta
  })
})

describe('cycleIndex', () => {
  it('wraps in both directions', () => {
    expect(cycleIndex(0, 1, 3)).toBe(1)
    expect(cycleIndex(2, 1, 3)).toBe(0)
    expect(cycleIndex(0, -1, 3)).toBe(2)
  })
  it('enters the cycle from "nothing spotlighted" (-1)', () => {
    expect(cycleIndex(-1, 1, 3)).toBe(0)
    expect(cycleIndex(-1, -1, 3)).toBe(2)
  })
  it('returns -1 for an empty rail', () => {
    expect(cycleIndex(-1, 1, 0)).toBe(-1)
  })
})

describe('partnerYear', () => {
  it('extracts the year from a date string', () => {
    expect(partnerYear('2019-03-01')).toBe('2019')
  })
  it('returns null for null/garbage', () => {
    expect(partnerYear(null)).toBeNull()
    expect(partnerYear('soon')).toBeNull()
  })
})
