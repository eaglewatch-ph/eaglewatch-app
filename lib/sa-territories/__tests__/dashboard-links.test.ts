import { describe, expect, it } from 'vitest'
import { filterPsStores, parsePsStoreFilters } from '@/lib/store-shifts/ps-store-filters'
import { filterStores, parseStoreFilters } from '@/lib/store-shifts/store-filters'
import type { StoreRollup } from '@/lib/store-shifts/manpower-rollup'
import { PS_CONFIG } from '@/lib/store-shifts/clients'
import { TERRITORY_CLIENTS, type TerritoryClientKey } from '../clients'
import { territoriesForwardHref, territoriesHref } from '../dashboard-links'
import { regionOptions } from '../region'
import { filterListStores, joinStores, listBrands, parseListFilters } from '../store-list'
import type { ClassifiedStore } from '../types'

const MCDO = TERRITORY_CLIENTS.mcdo.territoriesHref
const PS = TERRITORY_CLIENTS.planet_sports.territoriesHref

describe('old Dashboard links forward to Territories', () => {
  it.each([
    ['region', 'NCR', 'region=NCR'],
    ['region', 'Region 3', 'region=Region+3'],
    ['shift', 'night', 'shift=night'],
    ['hrs', '12', 'hrs=12'],
    ['q', 'north', 'q=north'],
    ['issues', '1', 'issues=1'],
    ['nowindow', '1', 'nowindow=1'],
    ['sa', 'Sample, Ana', 'sa=Sample%2C+Ana'],
    ['sa', 'none', 'sa=none'],
  ])("McDonald's %s=%s", (key, value, query) => {
    expect(territoriesForwardHref('mcdo', { [key]: value })).toBe(`${MCDO}?${query}`)
  })

  it.each([
    ['area', 'Visayas', 'region=Visayas'],
    ['area', 'Other', 'region=Other'],
    ['brand', 'Other', 'brand=Other'],
    ['sa', 'none', 'sa=none'],
    ['issues', '1', 'issues=1'],
    ['nowindow', '1', 'nowindow=1'],
    ['q', 'north', 'q=north'],
  ])('Planet Sports %s=%s', (key, value, query) => {
    expect(territoriesForwardHref('planet_sports', { [key]: value })).toBe(`${PS}?${query}`)
  })

  it('carries the trend range and drops the paging and as-of keys', () => {
    expect(
      territoriesForwardHref('mcdo', { shift: 'day', from: '2027-01-01', to: '2027-01-07', page: '3', wpage: '2', asof: '2026-12-01' }),
    ).toBe(`${MCDO}?shift=day&from=2027-01-01&to=2027-01-07`)
  })

  it.each<[string, TerritoryClientKey, Record<string, string>]>([
    ['View as SA', 'mcdo', { as: 'emp-1', sa: 'Sample, Ana' }],
    ['View as SA (Planet Sports)', 'planet_sports', { as: 'emp-1', area: 'NCR' }],
    ['a plain Dashboard link', 'mcdo', {}],
    ['only range, page and as-of keys', 'mcdo', { from: '2027-01-01', to: '2027-01-07', page: '2', asof: '2026-12-01' }],
    ["McDonald's garbage and defaults", 'mcdo', { region: 'Mars', shift: 'noon', hrs: 'x', issues: '0', q: '', sa: 'all' }],
    ['Planet Sports garbage and defaults', 'planet_sports', { area: 'Mars', brand: '', sa: 'all', nowindow: 'yes' }],
    // The other client's keys are not this Dashboard's filters.
    ["a McDonald's key on Planet Sports", 'planet_sports', { region: 'NCR', shift: 'day' }],
  ])('stays on the Dashboard: %s', (_name, client, params) => {
    expect(territoriesForwardHref(client, params)).toBeNull()
  })
})

describe('a forwarded link picks the stores the Dashboard picked', () => {
  const rows: { id: string; area: string | null; brand: string | null }[] = [
    { id: 'd1', area: 'NCR', brand: 'Converse' },
    { id: 'd2', area: 'Luzon', brand: 'Other' },
    { id: 'd3', area: null, brand: null },
    { id: 'd4', area: 'Somewhere else', brand: 'Converse' },
    { id: 'd5', area: 'Visayas', brand: 'Other' },
  ]
  const classified: ClassifiedStore[] = rows.map((r) => ({
    assignee: { kind: 'unassigned' },
    store: {
      detachmentId: r.id, name: `Store ${r.id}`, storeCode: null, status: 'operational', lat: null, lng: null,
      area: r.area, city: null, storeRegion: null, saEmployeeIds: [], needsReview: false, needsReviewReason: null,
    },
  }))
  const rolls = (region: (area: string | null) => string) =>
    rows.map((r) => ({ id: r.id, name: `Store ${r.id}`, city: null, area: r.area, brand: r.brand, region: region(r.area), saRefs: [] }) as unknown as StoreRollup)

  function onTerritories(clientKey: TerritoryClientKey, stores: StoreRollup[], href: string) {
    const client = TERRITORY_CLIENTS[clientKey]
    const rollup = { ok: true as const, stores, dq: [], noWindowIds: [], shiftCounts: {}, phonesUnavailable: false, storeGroups: null }
    const listed = joinStores(classified, rollup)
    const filters = parseListFilters(new URL(href, 'http://x').searchParams, client, {
      regions: regionOptions(listed, client.regionGroup),
      groups: [],
      brands: listBrands(stores),
    })
    return filterListStores(listed, filters, { client, saNames: new Map(), rollup }).map((s) => s.id)
  }

  it.each(['area=NCR', 'area=Luzon', 'area=Other', 'brand=Other', 'brand=Converse'])('Planet Sports %s', (query) => {
    const stores = rolls(PS_CONFIG.regionForArea)
    const old = filterPsStores(stores, parsePsStoreFilters(new URLSearchParams(query)), new Set()).map((s) => s.id)
    expect(old.length).toBeGreaterThan(0)
    const href = territoriesForwardHref('planet_sports', Object.fromEntries(new URLSearchParams(query)))!
    expect(onTerritories('planet_sports', stores, href)).toEqual(old)
  })

  it.each(['region=NCR', 'region=Region+3'])("McDonald's %s", (query) => {
    const stores = rolls((area) => (area === 'NCR' ? 'NCR' : 'Region 3'))
    const old = filterStores(stores, [], parseStoreFilters(new URLSearchParams(query)), new Set()).map((s) => s.id)
    const href = territoriesForwardHref('mcdo', Object.fromEntries(new URLSearchParams(query)))!
    expect(onTerritories('mcdo', stores, href)).toEqual(old)
  })
})

describe('territoriesHref', () => {
  it('writes only the keys the client uses, and the period only when given', () => {
    const filters = { region: { kind: 'value' as const, value: 'NCR' }, shift: 'night' as const, hours: 12 }
    expect(territoriesHref(TERRITORY_CLIENTS.mcdo, filters)).toBe(`${MCDO}?region=NCR&shift=night&hrs=12`)
    // Day only: a shift key there would name a filter the page cannot show.
    expect(territoriesHref(TERRITORY_CLIENTS.planet_sports, filters)).toBe(`${PS}?region=NCR`)
    expect(territoriesHref(TERRITORY_CLIENTS.mcdo, {})).toBe(MCDO)
  })
})
