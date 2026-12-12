import { describe, it, expect } from 'vitest'
import { showcaseSitesUnderSignal, typhoonRollup, subsOwnByMain } from '../sites-under-signal'
import type { SignalLevel } from '../colors'

const pins = [
  { id: 'a', name: 'Site A', clientId: 'c1', lat: 13.1, lng: 123.7, onDuty: 5, authorized: 6 }, // Albay
  { id: 'b', name: 'Site B', clientId: 'c2', lat: 10.3, lng: 123.9, onDuty: 3, authorized: 4 }, // Cebu (no signal)
  { id: 'c', name: 'Site C', clientId: 'c1', lat: 13.2, lng: 123.6, onDuty: 2, authorized: 2 }, // Albay
]
// Injected province resolver — maps the test coords to provinces.
const provinceFor = (lat: number) => (lat > 13 ? 'Albay' : 'Cebu')

describe('showcaseSitesUnderSignal', () => {
  const signals = new Map<string, SignalLevel>([['albay', 3]])

  it('returns only pins whose province carries a signal, enriched with on-duty', () => {
    const out = showcaseSitesUnderSignal(pins, signals, provinceFor)
    expect(out.map((s) => s.id).sort()).toEqual(['a', 'c'])
    expect(out.find((s) => s.id === 'a')).toMatchObject({ level: 3, onDuty: 5, province: 'Albay', clientId: 'c1' })
  })

  it('returns nothing when there are no signals', () => {
    expect(showcaseSitesUnderSignal(pins, new Map(), provinceFor)).toHaveLength(0)
  })

  it('rolls up site + guard counts by level', () => {
    const out = showcaseSitesUnderSignal(pins, signals, provinceFor)
    const r = typhoonRollup(out)
    expect(r.sites).toBe(2)
    expect(r.guards).toBe(7)
    expect(r.byLevel[3]).toEqual({ sites: 2, guards: 7 })
    expect(r.byLevel[1]).toEqual({ sites: 0, guards: 0 })
  })
})

describe('pooled subs under a signal (each site counts its OWN guards in the geographic rollup)', () => {
  // Albay (lat > 13) carries the signal, Cebu does not.
  const albay = new Map<string, SignalLevel>([['albay', 3]])
  const main = (lat: number) => ({ id: 'm', name: 'Main', clientId: 'c1', lat, lng: 123.7, onDuty: 8, authorized: 8 })               // pool total 8 = own 5 + sub 3
  const sub = (lat: number) => ({ id: 's', name: 'Sub', clientId: 'c1', lat, lng: 123.6, onDuty: 3, authorized: 3, pooled: true, pooledIntoId: 'm' }) // sub's OWN 3
  const rollup = (pins: Parameters<typeof showcaseSitesUnderSignal>[0]) => typhoonRollup(showcaseSitesUnderSignal(pins, albay, provinceFor))

  it('both inside the signal area: the pool is counted once (main own 5 + sub own 3 = 8)', () => {
    const out = showcaseSitesUnderSignal([main(13.1), sub(13.2)], albay, provinceFor)
    expect(out.find((s) => s.id === 's')).toMatchObject({ pooled: true, ownOnDuty: 3 })
    expect(out.find((s) => s.id === 'm')).toMatchObject({ pooled: false, ownOnDuty: 5, onDuty: 8 })
    const r = typhoonRollup(out)
    expect(r.sites).toBe(2)
    expect(r.guards).toBe(8)
    expect(r.byLevel[3]).toEqual({ sites: 2, guards: 8 })
  })

  it('only the sub inside the signal area: its own guards are counted, not dropped', () => {
    const r = rollup([main(10.3), sub(13.2)])
    expect(r.sites).toBe(1)
    expect(r.guards).toBe(3)
  })

  it('only the main inside the signal area: the main own guards, not the pool total', () => {
    const r = rollup([main(13.1), sub(10.3)])
    expect(r.sites).toBe(1)
    expect(r.guards).toBe(5)
  })

  it('a sub whose main is not on the map still counts its own guards', () => {
    expect(rollup([sub(13.2)]).guards).toBe(3)
  })

  it('a main with two subs: own = pool total minus every sub own, never negative', () => {
    const m = { ...main(13.1), onDuty: 10 }
    const s1 = { ...sub(13.2), id: 's1', onDuty: 3 }
    const s2 = { ...sub(13.2), id: 's2', onDuty: 4 }
    const out = showcaseSitesUnderSignal([m, s1, s2], albay, provinceFor)
    expect(out.find((s) => s.id === 'm')!.ownOnDuty).toBe(3)
    expect(typhoonRollup(out).guards).toBe(10)
    const stale = showcaseSitesUnderSignal([{ ...m, onDuty: 5 }, s1, s2], albay, provinceFor)
    expect(stale.find((s) => s.id === 'm')!.ownOnDuty).toBe(0)
  })

  it('a plain (unpooled) site own guards are its on-duty', () => {
    const out = showcaseSitesUnderSignal(pins, albay, provinceFor)
    expect(out.find((s) => s.id === 'a')!.ownOnDuty).toBe(5)
  })
})

describe('unmapped (coordinate-less) pooled subs still come out of the main own guards', () => {
  const albay = new Map<string, SignalLevel>([['albay', 3]])
  const main = { id: 'm', name: 'Main', clientId: 'c1', lat: 13.1, lng: 123.7, onDuty: 8, authorized: 8 } // pool total 8
  // The sub (own 3) has no coordinates: it never becomes a pin, but it is a raw pool member.
  const rows = [
    { health: 'green', on_duty: 8, pooled_into_detachment_id: null },
    { health: 'pooled', on_duty: 3, pooled_into_detachment_id: 'm' },
  ]

  it('subsOwnByMain sums every pooled row own on-duty per main, mapped or not', () => {
    const m = subsOwnByMain([...rows, { health: 'pooled', on_duty: 2, pooled_into_detachment_id: 'm' }, { health: 'pooled', on_duty: null, pooled_into_detachment_id: 'm' }])
    expect(m.get('m')).toBe(5)
  })

  it('ignores a non-pooled row carrying a stale pooled_into_detachment_id', () => {
    expect(subsOwnByMain([{ health: 'green', on_duty: 4, pooled_into_detachment_id: 'm' }]).size).toBe(0)
  })

  it('main in the signal area with an unmapped sub: rollup guards 5, not 8', () => {
    const out = showcaseSitesUnderSignal([main], albay, provinceFor, subsOwnByMain(rows))
    expect(out.find((s) => s.id === 'm')).toMatchObject({ onDuty: 8, ownOnDuty: 5 })
    expect(typhoonRollup(out).guards).toBe(5)
  })
})
