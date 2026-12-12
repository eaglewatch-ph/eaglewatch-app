import { describe, it, expect } from 'vitest'
import {
  pickSoundoffDefaultDetachment,
  pickUsualDetachment,
  sortDetachmentsByRelevance,
  recentPickableIds,
} from './default-detachment'

const HOME = 'home-det'
const RETIRO = 'retiro-det'
const EDSA = 'edsa-det'
const TERMINATED = 'terminated-det'

describe('pickSoundoffDefaultDetachment', () => {
  it('prefers the most-recently-used active detachment over a stale home (Caracas case)', () => {
    // Home says Edsa, but he actually files at Retiro.
    expect(
      pickSoundoffDefaultDetachment({
        recentDetachmentIds: [RETIRO, RETIRO, EDSA],
        activeDetachmentIds: [EDSA, RETIRO],
        homeDetachmentId: EDSA,
      }),
    ).toBe(RETIRO)
  })

  it('falls back to home when the guard has no recent sound-offs', () => {
    expect(
      pickSoundoffDefaultDetachment({
        recentDetachmentIds: [],
        activeDetachmentIds: [HOME, RETIRO],
        homeDetachmentId: HOME,
      }),
    ).toBe(HOME)
  })

  it('returns home when the guard always files at home', () => {
    expect(
      pickSoundoffDefaultDetachment({
        recentDetachmentIds: [HOME, HOME],
        activeDetachmentIds: [HOME],
        homeDetachmentId: HOME,
      }),
    ).toBe(HOME)
  })

  it('skips a most-recent post that is no longer active and picks the next active one', () => {
    expect(
      pickSoundoffDefaultDetachment({
        recentDetachmentIds: [TERMINATED, RETIRO],
        activeDetachmentIds: [RETIRO, HOME],
        homeDetachmentId: HOME,
      }),
    ).toBe(RETIRO)
  })

  it('never pre-selects a terminated/inactive home (stranded guard)', () => {
    expect(
      pickSoundoffDefaultDetachment({
        recentDetachmentIds: [],
        activeDetachmentIds: [RETIRO],
        homeDetachmentId: TERMINATED, // not in active set
      }),
    ).toBeNull()
  })

  it('uses the most-recent active post even when the home is terminated', () => {
    expect(
      pickSoundoffDefaultDetachment({
        recentDetachmentIds: [RETIRO],
        activeDetachmentIds: [RETIRO],
        homeDetachmentId: TERMINATED,
      }),
    ).toBe(RETIRO)
  })

  it('ignores null/undefined entries in the recent list', () => {
    expect(
      pickSoundoffDefaultDetachment({
        recentDetachmentIds: [null, undefined, RETIRO],
        activeDetachmentIds: [RETIRO, HOME],
        homeDetachmentId: HOME,
      }),
    ).toBe(RETIRO)
  })

  it('returns null when nothing is usable', () => {
    expect(
      pickSoundoffDefaultDetachment({
        recentDetachmentIds: [TERMINATED],
        activeDetachmentIds: [],
        homeDetachmentId: null,
      }),
    ).toBeNull()
  })

  it('accepts a Set for activeDetachmentIds', () => {
    expect(
      pickSoundoffDefaultDetachment({
        recentDetachmentIds: [RETIRO],
        activeDetachmentIds: new Set([RETIRO]),
        homeDetachmentId: null,
      }),
    ).toBe(RETIRO)
  })
})

describe('pickUsualDetachment', () => {
  it('returns the most-frequent active detachment (the usual post)', () => {
    // Retiro 3×, Edsa 2× → Retiro is usual.
    expect(
      pickUsualDetachment([RETIRO, EDSA, RETIRO, EDSA, RETIRO], [RETIRO, EDSA]),
    ).toBe(RETIRO)
  })

  it('returns null when no store clears the minCount threshold', () => {
    // Most-recent-first: one-off cover yesterday, thin history → no clear usual.
    expect(pickUsualDetachment([EDSA, RETIRO], [EDSA, RETIRO])).toBeNull()
  })

  it('honours a custom minCount', () => {
    expect(pickUsualDetachment([RETIRO, RETIRO], [RETIRO], 2)).toBe(RETIRO)
  })

  it('ignores inactive/unknown and null ids', () => {
    expect(
      pickUsualDetachment([TERMINATED, null, RETIRO, RETIRO, RETIRO], [RETIRO]),
    ).toBe(RETIRO)
  })

  it('breaks ties toward the more-recent store', () => {
    // Both appear 3×; RETIRO is more recent (appears first).
    expect(
      pickUsualDetachment([RETIRO, EDSA, RETIRO, EDSA, RETIRO, EDSA], [RETIRO, EDSA]),
    ).toBe(RETIRO)
  })

  it('returns null on empty history', () => {
    expect(pickUsualDetachment([], [RETIRO])).toBeNull()
  })
})

describe('sortDetachmentsByRelevance', () => {
  // The alphabetical head of the real roster — and the store that collected
  // rows from 15 guards because it sat at the top of the picker.
  const AF = { id: 'af', name: 'Abercrombie & Fitch - Mall of Asia' }
  const ABIVA = { id: 'ab', name: 'Abiva Publishing' }
  const HD = { id: 'hd', name: 'McDo Store 070' }
  const BSU = { id: 'bsu', name: 'McDo Store 045' }
  const alphabetical = [AF, ABIVA, BSU, HD]

  it('lifts the guard’s real post above the alphabetical trap at the top', () => {
    const out = sortDetachmentsByRelevance(alphabetical, {
      recentDetachmentIds: ['hd', 'hd', 'hd'],
      homeDetachmentId: 'hd',
    })
    expect(out[0].id).toBe('hd')
    expect(out.map((d) => d.id)).toEqual(['hd', 'af', 'ab', 'bsu'])
  })

  it('orders multiple recent posts most-recent-first', () => {
    const out = sortDetachmentsByRelevance(alphabetical, {
      recentDetachmentIds: ['bsu', 'hd', 'bsu'],
    })
    expect(out.slice(0, 2).map((d) => d.id)).toEqual(['bsu', 'hd'])
  })

  it('places home directly after the recent posts, not above them', () => {
    // Where a guard last actually filed beats a stale home assignment — the
    // same precedence pickSoundoffDefaultDetachment uses.
    const out = sortDetachmentsByRelevance(alphabetical, {
      recentDetachmentIds: ['hd'],
      homeDetachmentId: 'bsu',
    })
    expect(out.map((d) => d.id)).toEqual(['hd', 'bsu', 'af', 'ab'])
  })

  it('keeps the incoming alphabetical order for everything unranked', () => {
    const out = sortDetachmentsByRelevance(alphabetical, { recentDetachmentIds: [] })
    expect(out.map((d) => d.id)).toEqual(['af', 'ab', 'bsu', 'hd'])
  })

  it('never drops a store — every one stays reachable via search', () => {
    const out = sortDetachmentsByRelevance(alphabetical, {
      recentDetachmentIds: ['hd', 'nope-not-in-pool'],
      homeDetachmentId: 'also-gone',
    })
    expect(out).toHaveLength(alphabetical.length)
    expect(new Set(out.map((d) => d.id))).toEqual(new Set(['af', 'ab', 'bsu', 'hd']))
  })

  it('tolerates nulls and duplicates in the recent list', () => {
    const out = sortDetachmentsByRelevance(alphabetical, {
      recentDetachmentIds: [null, 'hd', undefined, 'hd'],
    })
    expect(out[0].id).toBe('hd')
  })

  it('does not mutate the caller’s array', () => {
    const input = [...alphabetical]
    sortDetachmentsByRelevance(input, { recentDetachmentIds: ['hd'] })
    expect(input.map((d) => d.id)).toEqual(['af', 'ab', 'bsu', 'hd'])
  })
})

describe('recentPickableIds', () => {
  it('returns recent ids in order, deduped, active only', () => {
    expect(
      recentPickableIds(['hd', 'gone', 'hd', null, 'bsu'], new Set(['hd', 'bsu'])),
    ).toEqual(['hd', 'bsu'])
  })

  it('caps the list so the picker header does not swallow the whole roster', () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    expect(recentPickableIds(ids, new Set(ids), 3)).toEqual(['a', 'b', 'c'])
  })

  it('returns empty when nothing recent is still pickable', () => {
    expect(recentPickableIds(['terminated'], new Set(['hd']))).toEqual([])
  })
})
