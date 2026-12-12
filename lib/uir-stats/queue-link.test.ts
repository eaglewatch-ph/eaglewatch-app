import { describe, it, expect } from 'vitest'
import { uirQueueLinks, uirSectionForClientName } from './queue-link'
import { UIR_SECTIONS } from '@/lib/uir/sections'
import { defaultRange, type UirStatsParams } from './params'

const CLIENTS = [
  { id: 'c-mcdo', name: 'McDonalds' },
  { id: 'c-ps', name: 'Planet Sports' },
  { id: 'c-other', name: 'Jollibee' },
]

const base = (o: Partial<UirStatsParams> = {}): UirStatsParams => ({
  ...defaultRange('2026-09-11'), by: 'day', basis: 'incident', cmp: false,
  status: ['pending'], risk: null, client: null, area: null, city: null, region: null, pc: null,
  det: null, store: null, sa: null, guard: null, reviewer: null, type: null,
  agency: null, ctrl: null, photos: null, gps: null, nosa: null, hour: null, dow: null, tbl: [],
  ...o,
})

describe('uirSectionForClientName', () => {
  it('maps a named client to its own section', () => {
    expect(uirSectionForClientName('McDonalds').key).toBe('mcdonalds')
    expect(uirSectionForClientName('Planet Sports').key).toBe('planet-sports')
  })
  it('sends every other client to the catch-all, not to McDonald’s', () => {
    expect(uirSectionForClientName('Jollibee').key).toBe('other')
    // The regression this whole module exists for: the bare `/uir` path is the
    // McDonald's queue, so "no section matched" must never resolve to it.
    expect(uirSectionForClientName('Jollibee').basePath).not.toBe(UIR_SECTIONS.mcdonalds.basePath)
  })
  it('is not case- or whitespace-sensitive', () => {
    expect(uirSectionForClientName('  planet sports ').key).toBe('planet-sports')
  })
})

describe('uirQueueLinks', () => {
  it('opens the CLIENT’s queue, not McDonald’s, when a client is filtered', () => {
    const [link, ...rest] = uirQueueLinks(base({ client: 'c-ps' }), { clients: CLIENTS })
    expect(rest).toEqual([])
    expect(link.href.startsWith(UIR_SECTIONS['planet-sports'].basePath)).toBe(true)
  })

  it('carries the filters the queue actually reads', () => {
    const [link] = uirQueueLinks(
      base({ client: 'c-mcdo', from: '2026-08-01', to: '2026-08-31', store: 's-1', sa: 'sa-1' }),
      { clients: CLIENTS },
    )
    const q = new URLSearchParams(link.href.split('?')[1])
    expect(q.get('from')).toBe('2026-08-01')
    expect(q.get('to')).toBe('2026-08-31')
    expect(q.get('store')).toBe('s-1')
    expect(q.get('sa')).toBe('sa-1')
  })

  it('drops `guard`, which means an employee id here and a free-text name there', () => {
    const [link] = uirQueueLinks(base({ client: 'c-mcdo', guard: 'emp-uuid' }), { clients: CLIENTS })
    expect(new URLSearchParams(link.href.split('?')[1]).get('guard')).toBeNull()
  })

  it('offers one link per section when the view spans every client', () => {
    const links = uirQueueLinks(base(), { clients: CLIENTS })
    expect(links.map((l) => l.key).sort()).toEqual(['mcdonalds', 'other', 'planet-sports'])
  })

  it('does not guess a section when the client id resolves to no known name', () => {
    const links = uirQueueLinks(base({ client: 'c-ghost' }), { clients: CLIENTS })
    expect(links).toHaveLength(3)
  })
})
