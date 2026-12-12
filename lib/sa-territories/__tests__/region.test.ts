import { describe, expect, it } from 'vitest'
import {
  facetFilterFromParam,
  facetFilterToParam,
  filterStoresByFacets,
  groupOptions,
  matchesFacet,
  regionOptions,
} from '../region'
import type { TerritoryStore } from '../types'

const store = (over: Partial<TerritoryStore> = {}): TerritoryStore => ({
  detachmentId: 'd',
  name: 'Store',
  storeCode: null,
  status: 'operational',
  lat: null,
  lng: null,
  area: null,
  city: null,
  storeRegion: null,
  saEmployeeIds: [],
  needsReview: false,
  needsReviewReason: null,
  ...over,
})

describe('regionOptions', () => {
  it('puts All first, then areas as stored (sorted), with counts', () => {
    const opts = regionOptions([
      store({ area: 'Luzon' }),
      store({ area: 'NCR' }),
      store({ area: 'Luzon' }),
      store({ area: 'Luzon' }),
    ])
    expect(opts.map((o) => [o.label, o.count])).toEqual([
      ['All', 4],
      ['Luzon', 3],
      ['NCR', 1],
    ])
    expect(opts[0].filter).toEqual({ kind: 'all' })
    expect(opts[1].filter).toEqual({ kind: 'value', value: 'Luzon' })
  })

  it('does not hard-code regions or normalise case', () => {
    const opts = regionOptions([store({ area: 'Region 3' }), store({ area: 'metro manila' })])
    expect(opts.map((o) => o.label)).toEqual(['All', 'metro manila', 'Region 3'])
  })

  it('adds "No region" last for null / blank areas only when present', () => {
    expect(regionOptions([store({ area: 'NCR' })]).map((o) => o.label)).toEqual(['All', 'NCR'])
    const opts = regionOptions([store({ area: null }), store({ area: '  ' }), store({ area: 'NCR' })])
    expect(opts.map((o) => [o.label, o.count])).toEqual([
      ['All', 3],
      ['NCR', 1],
      ['No region', 2],
    ])
    expect(opts[2].filter).toEqual({ kind: 'none' })
  })

  it('gives only All for no stores', () => {
    expect(regionOptions([]).map((o) => [o.label, o.count])).toEqual([['All', 0]])
  })
})

describe('groupOptions (McDo group)', () => {
  it('derives groups from storeRegion with All groups first and No group for null', () => {
    const opts = groupOptions([
      store({ storeRegion: 'SOUTH' }),
      store({ storeRegion: 'NORTH' }),
      store({ storeRegion: null }),
    ])
    expect(opts.map((o) => [o.label, o.count])).toEqual([
      ['All groups', 3],
      ['NORTH', 1],
      ['SOUTH', 1],
      ['No group', 1],
    ])
  })
})

describe('matchesFacet / filterStoresByFacets', () => {
  const stores = [
    store({ detachmentId: '1', area: 'Luzon', storeRegion: 'NORTH' }),
    store({ detachmentId: '2', area: 'NCR', storeRegion: 'SOUTH' }),
    store({ detachmentId: '3', area: null, storeRegion: null }),
  ]

  it('matches all / none / value', () => {
    expect(matchesFacet(null, { kind: 'all' })).toBe(true)
    expect(matchesFacet(null, { kind: 'none' })).toBe(true)
    expect(matchesFacet('  ', { kind: 'none' })).toBe(true)
    expect(matchesFacet('NCR', { kind: 'none' })).toBe(false)
    expect(matchesFacet('NCR', { kind: 'value', value: 'NCR' })).toBe(true)
    expect(matchesFacet('Luzon', { kind: 'value', value: 'NCR' })).toBe(false)
    expect(matchesFacet(null, { kind: 'value', value: 'NCR' })).toBe(false)
  })

  it('combines region and group', () => {
    const ids = (r: Parameters<typeof filterStoresByFacets>[1], g?: Parameters<typeof filterStoresByFacets>[2]) =>
      filterStoresByFacets(stores, r, g).map((s) => s.detachmentId)
    expect(ids({ kind: 'all' })).toEqual(['1', '2', '3'])
    expect(ids({ kind: 'value', value: 'Luzon' })).toEqual(['1'])
    expect(ids({ kind: 'none' })).toEqual(['3'])
    expect(ids({ kind: 'all' }, { kind: 'value', value: 'SOUTH' })).toEqual(['2'])
    expect(ids({ kind: 'value', value: 'Luzon' }, { kind: 'value', value: 'SOUTH' })).toEqual([])
  })
})

describe('facet param round trip', () => {
  const opts = regionOptions([store({ area: 'Luzon' }), store({ area: null })])

  it('maps params to filters, falling back to All for unknown values', () => {
    expect(facetFilterFromParam(undefined, opts)).toEqual({ kind: 'all' })
    expect(facetFilterFromParam('all', opts)).toEqual({ kind: 'all' })
    expect(facetFilterFromParam('Luzon', opts)).toEqual({ kind: 'value', value: 'Luzon' })
    expect(facetFilterFromParam('none', opts)).toEqual({ kind: 'none' })
    expect(facetFilterFromParam('Atlantis', opts)).toEqual({ kind: 'all' })
  })

  it('serialises filters', () => {
    expect(facetFilterToParam({ kind: 'all' })).toBe('all')
    expect(facetFilterToParam({ kind: 'none' })).toBe('none')
    expect(facetFilterToParam({ kind: 'value', value: 'Luzon' })).toBe('Luzon')
  })
})
