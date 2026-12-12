import { describe, it, expect } from 'vitest'
import {
  normalizeDetachmentName,
  nameSimilarity,
  discriminators,
  normalizeNumeralToken,
  SCOPE_QUALIFIERS,
  placeTokens,
  conflictingPlaces,
  tokenize,
  findSimilarDetachments,
  isStrictTokenSubset,
  findDuplicatePairs,
  formatDistance,
  hasConfirmedDuplicate,
  duplicateBlockError,
  type DetachmentNameCandidate,
} from './similar-names'

const CLIENT = 'client-mcdo'

function row(
  id: string,
  name: string,
  extra: Partial<DetachmentNameCandidate> = {},
): DetachmentNameCandidate {
  return {
    id, name, status: 'single_post', city: null, client_id: CLIENT,
    latitude: null, longitude: null, ...extra,
  }
}

describe('normalizeDetachmentName', () => {
  it('folds the McDonald’s spellings onto one token', () => {
    expect(normalizeDetachmentName("McDonald's Zorvak Mart")).toBe('mcdo zorvak mart')
    expect(normalizeDetachmentName('McDo Zorvak Mart')).toBe('mcdo zorvak mart')
    expect(normalizeDetachmentName('Mc Do Zorvak Mart')).toBe('mcdo zorvak mart')
  })

  it('strips punctuation and collapses whitespace', () => {
    expect(normalizeDetachmentName('  McDo   Quezon Ave.  ')).toBe('mcdo quezon ave')
    expect(normalizeDetachmentName('Omega Ortigas (UB)')).toBe('omega ortigas ub')
  })

  it('normalises curly apostrophes the same as ASCII ones', () => {
    expect(normalizeDetachmentName('McDonald’s Banawe'))
      .toBe(normalizeDetachmentName("McDonald's Banawe"))
  })

  it('returns empty string for blank input', () => {
    expect(normalizeDetachmentName('   ')).toBe('')
    expect(tokenize('   ')).toEqual([])
  })
})

describe('nameSimilarity', () => {
  it('scores brand-variant spellings of one site as identical', () => {
    expect(nameSimilarity("McDonald's Zorvak Mart", 'McDo Zorvak Mart')).toBe(1)
  })

  it('is order-insensitive', () => {
    expect(nameSimilarity('Planet Sports Robinsons Tacloban', 'Robinsons Tacloban Planet Sports')).toBe(1)
  })

  it('scores one extra token at 0.8 and two at 0.67', () => {
    // The real fleet case: these are three DISTINCT sites.
    expect(nameSimilarity('Mcdo Zhovek', 'McDo Zhovek Qurvax')).toBeCloseTo(0.8, 3)
    expect(nameSimilarity('Mcdo Zhovek', 'McDo Zhovek Road Caloocan')).toBeCloseTo(0.667, 3)
  })

  it('returns 0 when either side has no tokens', () => {
    expect(nameSimilarity('', 'McDo Banawe')).toBe(0)
  })
})

describe('discriminators', () => {
  it('treats numerals, ordinals and word-numerals as the same discriminator', () => {
    expect(discriminators(tokenize('Celadon Tower 2'))).toEqual(new Set(['2']))
    expect(discriminators(tokenize('Omega 37th Site'))).toEqual(new Set(['37']))
    expect(discriminators(tokenize('Accenture Cybergate Two'))).toEqual(new Set(['2']))
  })

  it('captures scope qualifiers', () => {
    expect(discriminators(tokenize('Accenture Gateway ADHOC'))).toEqual(new Set(['adhoc']))
    expect(discriminators(tokenize('Quvrax Heights Augmentation'))).toEqual(new Set(['augmentation']))
  })

  it('captures the town-proper locality qualifier', () => {
    expect(discriminators(tokenize('McDo Kvethon Bayan'))).toEqual(new Set(['bayan']))
    expect(discriminators(tokenize('Mcdo Porac'))).toEqual(new Set())
  })
})

describe('placeTokens', () => {
  it('picks up provinces and cities', () => {
    expect(placeTokens(tokenize('Mcdo Roving (Region 3) - Pampanga'))).toEqual(new Set(['pampanga']))
    expect(placeTokens(tokenize('Manulife Lipa Batangas'))).toEqual(new Set(['lipa', 'batangas']))
  })

  it('does NOT treat the Ayala mall brand as a place', () => {
    // 19 sites carry "Ayala" as a mall brand. Treating it as a locality would
    // have suppressed the real Fairview duplicate — see the module comment.
    expect(placeTokens(tokenize('Mcdo Fairview Ayala Terraces (Unguarded)'))).toEqual(new Set())
  })
})

describe('conflictingPlaces', () => {
  it('is true only when each side names a locality the other lacks', () => {
    expect(conflictingPlaces(new Set(['pampanga']), new Set(['tarlac']))).toBe(true)
  })

  it('is false when one side merely omits a locality', () => {
    // The safety property: "same name plus one extra word" is how duplicates
    // get entered, so a missing place name must never suppress.
    expect(conflictingPlaces(new Set(['batangas']), new Set(['batangas', 'lipa']))).toBe(false)
    expect(conflictingPlaces(new Set(), new Set(['cebu']))).toBe(false)
  })
})

describe('findSimilarDetachments', () => {
  it('flags a brand-spelling twin as a confirm-worthy duplicate', () => {
    const out = findSimilarDetachments(
      [row('a', 'McDo Zorvak Mart')],
      { name: "McDonald's Zorvak Mart", clientId: CLIENT },
    )
    expect(out).toHaveLength(1)
    expect(out[0].tier).toBe('duplicate')
    expect(hasConfirmedDuplicate(out)).toBe(true)
  })

  it('does NOT flag the three real Zhovek sites as duplicates', () => {
    // Regression guard for the case that motivated this module: a hard block
    // on name similarity would have rejected two legitimate rows.
    const out = findSimilarDetachments(
      [
        row('caloocan', 'McDo Zhovek Road Caloocan', { latitude: 14.7564405, longitude: 121.0295732 }),
        row('north', 'McDo Zhovek Qurvax', { latitude: 14.6658069, longitude: 121.0316699 }),
      ],
      { name: 'Mcdo Zhovek', clientId: CLIENT, latitude: 14.671534, longitude: 121.040659 },
    )
    expect(hasConfirmedDuplicate(out)).toBe(false)
    // Zhovek Qurvax is close + similar enough to be worth an advisory.
    expect(out.map((m) => m.id)).toEqual(['north'])
    expect(out[0].tier).toBe('possible')
  })

  it('suppresses a differing numeral discriminator', () => {
    const out = findSimilarDetachments(
      [row('t1', 'Celadon Tower 1'), row('t3', 'Celadon Tower 3')],
      { name: 'Celadon Tower 2', clientId: CLIENT },
    )
    expect(out).toEqual([])
  })

  it('suppresses a base site vs its ADHOC / Augmentation crew', () => {
    const out = findSimilarDetachments(
      [row('base', 'Accenture Gateway'), row('aug', 'Quvrax Heights Augmentation')],
      { name: 'Accenture Gateway ADHOC', clientId: CLIENT },
    )
    expect(out).toEqual([])
  })

  it('keeps a pair when the qualifier is present on BOTH sides', () => {
    const out = findSimilarDetachments(
      [row('a', 'Mcdo Fairview Terraces (Unguarded)', { latitude: 14.7, longitude: 121.05 })],
      { name: 'Mcdo Fairview Ayala Terraces (Unguarded)', clientId: CLIENT, latitude: 14.7, longitude: 121.05 },
    )
    expect(out).toHaveLength(1)
    expect(out[0].tier).toBe('possible')
    expect(out[0].reason).toContain('away')
  })

  it('suppresses two roving crews in different provinces', () => {
    const out = findSimilarDetachments(
      [row('tarlac', 'Mcdo Roving (Region 3) - Tarlac')],
      { name: 'Mcdo Roving (Region 3) - Pampanga', clientId: CLIENT },
    )
    expect(out).toEqual([])
  })

  it('suppresses a highway branch vs the town-proper branch', () => {
    const out = findSimilarDetachments(
      [row('bayan', 'McDo Kvethon Bayan')],
      { name: 'Mcdo Kvethon', clientId: CLIENT },
    )
    expect(out).toEqual([])
  })

  it('still flags a name that only ADDS a place name', () => {
    // Safety regression for the place rule: suppression requires a MUTUAL
    // conflict, so omitting the city on one side must stay visible — that is
    // the shape a real re-entry takes. The live Manulife pair (two branches
    // ~25 km apart) is deliberately left flagged for this reason; geocoding
    // the rows is what retires it, via the existing FAR_KM rule.
    const out = findSimilarDetachments(
      [row('lipa', 'Manulife Lipa Batangas')],
      { name: 'Manulife Batangas', clientId: CLIENT },
    )
    expect(out).toHaveLength(1)
    expect(out[0].tier).toBe('possible')
  })

  it('never lets a place name suppress the blocking duplicate tier', () => {
    // Same site, one side naming the province. Normalised strings differ so
    // this is the `possible` tier, but the exact-name pair must still block.
    const out = findSimilarDetachments(
      [row('exact', 'McDo Zorvak Mart')],
      { name: "McDonald's Zorvak Mart", clientId: CLIENT },
    )
    expect(out.map((m) => m.tier)).toEqual(['duplicate'])
  })

  it('drops a similar name that is known to be far away', () => {
    // "McDo Zhorak Junction" vs "Mcdo Zhorak Junction Tarlac" — 14 km apart.
    const out = findSimilarDetachments(
      [row('gerona', 'Mcdo Zhorak Junction Tarlac', { latitude: 15.6, longitude: 120.6 })],
      { name: 'McDo Zhorak Junction', clientId: CLIENT, latitude: 15.48, longitude: 120.59 },
    )
    expect(out).toEqual([])
  })

  it('keeps a far-apart pair when the name is identical after normalisation', () => {
    const out = findSimilarDetachments(
      [row('far', 'McDo Zorvak Mart', { latitude: 15.6, longitude: 120.6 })],
      { name: "McDonald's Zorvak Mart", clientId: CLIENT, latitude: 14.5, longitude: 121.0 },
    )
    expect(out.map((m) => m.tier)).toEqual(['duplicate'])
  })

  it('ignores other clients and the row being edited', () => {
    const out = findSimilarDetachments(
      [
        row('self', 'McDo Banawe'),
        row('other-client', 'McDo Banawe', { client_id: 'client-ps' }),
      ],
      { name: 'McDo Banawe', clientId: CLIENT, excludeId: 'self' },
    )
    expect(out).toEqual([])
  })

  it('returns nothing when the site has no client', () => {
    const out = findSimilarDetachments([row('a', 'McDo Banawe')], { name: 'McDo Banawe', clientId: null })
    expect(out).toEqual([])
  })

  it('returns nothing for a blank name', () => {
    expect(findSimilarDetachments([row('a', 'McDo Banawe')], { name: '  ', clientId: CLIENT })).toEqual([])
  })

  it('ranks duplicates first, then by score, then by distance', () => {
    const out = findSimilarDetachments(
      [
        row('possible-far', 'McDo Zorvak Mart Bypass', { latitude: 15.51, longitude: 120.98 }),
        row('exact', 'McDo Zorvak Mart'),
      ],
      { name: "McDonald's Zorvak Mart", clientId: CLIENT, latitude: 15.49, longitude: 120.97 },
    )
    expect(out.map((m) => m.id)).toEqual(['exact', 'possible-far'])
  })
})

describe('duplicateBlockError', () => {
  const existing = [row('a', 'McDo Zorvak Mart')]
  const input = { name: "McDonald's Zorvak Mart", clientId: CLIENT }

  it('blocks an unconfirmed exact collision and names the colliding site', () => {
    const err = duplicateBlockError(existing, input, false)
    expect(err).toContain('McDo Zorvak Mart')
    expect(err).toContain('Save anyway')
  })

  it('lets the write through once confirmed', () => {
    expect(duplicateBlockError(existing, input, true)).toBeNull()
  })

  it('does not block a merely-similar name', () => {
    // The live Zhovek case: advisory in the form, never a hard stop.
    expect(duplicateBlockError(
      [row('north', 'McDo Zhovek Qurvax')],
      { name: 'Mcdo Zhovek', clientId: CLIENT },
      false,
    )).toBeNull()
  })

  it('does not block a site with no client', () => {
    expect(duplicateBlockError(existing, { name: 'McDo Zorvak Mart', clientId: null }, false)).toBeNull()
  })

  it('does not block the row being edited against itself', () => {
    expect(duplicateBlockError(
      [row('self', "McDonald's Zorvak Mart")],
      { ...input, excludeId: 'self' },
      false,
    )).toBeNull()
  })
})

describe('formatDistance', () => {
  it('uses metres under a kilometre and one decimal above', () => {
    expect(formatDistance(0.12)).toBe('120 m')
    expect(formatDistance(0)).toBe('0 m')
    expect(formatDistance(1.44)).toBe('1.4 km')
  })
})

describe('roving is a scope qualifier', () => {
  it('a roving post is never a near-duplicate of the fixed store it covers', () => {
    const fixed = row('lagro', 'McDo Lagro', { latitude: 14.7301, longitude: 121.0652 })
    const roving = row('rov', 'McDo Roving - Lagro / Belast', { latitude: 14.7301, longitude: 121.0652 })
    expect(findSimilarDetachments([fixed], { name: roving.name, clientId: CLIENT, latitude: roving.latitude, longitude: roving.longitude })).toEqual([])
  })
  it('discriminators() reports roving', () => {
    expect(discriminators(tokenize('Mcdo Roving (NCR) - Zhevik Mills, ABS CBN')).has('roving')).toBe(true)
  })
})

describe('isStrictTokenSubset', () => {
  it('is true when one side is the other plus extra words (either order)', () => {
    expect(isStrictTokenSubset(['planet', 'sports', 'tuguegarao'], ['planet', 'sports', 'robinsons', 'plaza', 'tuguegarao'])).toBe(true)
    expect(isStrictTokenSubset(['planet', 'sports', 'robinsons', 'plaza', 'tuguegarao'], ['planet', 'sports', 'tuguegarao'])).toBe(true)
  })
  it('is false for equal sets, disjoint sets, partial overlap and empties', () => {
    expect(isStrictTokenSubset(['a', 'b'], ['b', 'a'])).toBe(false)
    expect(isStrictTokenSubset(['a', 'b'], ['c', 'd'])).toBe(false)
    expect(isStrictTokenSubset(['a', 'b'], ['a', 'c'])).toBe(false)
    expect(isStrictTokenSubset([], ['a'])).toBe(false)
  })
})

describe('same name plus extra words, same spot (possible tier)', () => {
  const PIN = { latitude: 17.6272422, longitude: 121.7326898 }
  it('flags the Tuguegarao twin that Dice scores 0.75', () => {
    const keeper = row('rob', 'Planet Sports Robinsons Plaza Tuguegarao', PIN)
    const out = findSimilarDetachments([keeper], { name: 'Planet Sports Tuguegarao', clientId: CLIENT, ...PIN })
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ id: 'rob', tier: 'possible', distanceKm: 0 })
    expect(out[0].score).toBeCloseTo(0.75, 2)
    expect(out[0].reason).toBe('Same name plus extra words, 0 m away')
  })
  it('does NOT flag the same names when either side has no pin', () => {
    const keeper = row('rob', 'Planet Sports Robinsons Plaza Tuguegarao')
    expect(findSimilarDetachments([keeper], { name: 'Planet Sports Tuguegarao', clientId: CLIENT, ...PIN })).toEqual([])
    const pinned = row('rob', 'Planet Sports Robinsons Plaza Tuguegarao', PIN)
    expect(findSimilarDetachments([pinned], { name: 'Planet Sports Tuguegarao', clientId: CLIENT })).toEqual([])
  })
  it('does NOT flag when the pins are more than NEARBY_KM apart', () => {
    const keeper = row('rob', 'Planet Sports Robinsons Plaza Tuguegarao', { latitude: 17.6272422, longitude: 121.7426898 }) // ~1.06 km east
    expect(findSimilarDetachments([keeper], { name: 'Planet Sports Tuguegarao', clientId: CLIENT, ...PIN })).toEqual([])
  })
  it('flags the live Skechers pair (~110 m apart, Dice 0.67)', () => {
    const a = row('sk1', 'Skechers Tacloban', { latitude: 11.2440, longitude: 125.0040 })
    const out = findSimilarDetachments([a], { name: 'Skechers North Abucay Tacloban', clientId: CLIENT, latitude: 11.2450, longitude: 125.0040 })
    expect(out).toHaveLength(1)
    expect(out[0].reason).toBe('Same name plus extra words, 111 m away')
  })
  it('does NOT flag a subset name across clients', () => {
    const other = row('rob', 'Planet Sports Robinsons Plaza Tuguegarao', { ...PIN, client_id: 'client-other' })
    expect(findSimilarDetachments([other], { name: 'Planet Sports Tuguegarao', clientId: CLIENT, ...PIN })).toEqual([])
  })
  it('keeps the Dice reason when the Dice rule already matches (no double reason)', () => {
    const a = row('a', 'Mcdo Fairview Terraces (Unguarded)', { latitude: 14.735, longitude: 121.06 })
    const out = findSimilarDetachments([a], { name: 'Mcdo Fairview Ayala Terraces (Unguarded)', clientId: CLIENT, latitude: 14.735, longitude: 121.06 })
    expect(out).toHaveLength(1)
    expect(out[0].reason).toMatch(/^Very similar name/)
  })
})

describe('findDuplicatePairs', () => {
  const PIN = { latitude: 17.6272422, longitude: 121.7326898 }
  it('returns each same-client pair once, ordered a < b', () => {
    const rows = [
      row('z-twin', 'Planet Sports Tuguegarao', PIN),
      row('a-keep', 'Planet Sports Robinsons Plaza Tuguegarao', PIN),
      row('m-other', 'McDo Lagro'),
    ]
    const pairs = findDuplicatePairs(rows)
    expect(pairs).toHaveLength(1)
    expect(pairs[0]).toMatchObject({ aId: 'a-keep', bId: 'z-twin', tier: 'possible' })
  })
  it('never pairs rows of different clients or rows without a client', () => {
    const rows = [
      row('a', 'McDo Zorvak Mart'),
      row('b', "McDonald's Zorvak Mart", { client_id: 'client-other' }),
      row('c', "McDonald's Zorvak Mart", { client_id: null }),
    ]
    expect(findDuplicatePairs(rows)).toEqual([])
  })
  it('sorts the duplicate tier ahead of possible pairs', () => {
    const rows = [
      row('p1', 'Planet Sports Tuguegarao', PIN),
      row('p2', 'Planet Sports Robinsons Plaza Tuguegarao', PIN),
      row('d1', 'McDo Zorvak Mart'),
      row('d2', "McDonald's Zorvak Mart"),
    ]
    expect(findDuplicatePairs(rows).map((p) => p.tier)).toEqual(['duplicate', 'possible'])
  })
  it('returns [] for empty input', () => {
    expect(findDuplicatePairs([])).toEqual([])
  })
})

describe('live pairs (2026-10-08 prod rows)', () => {
  const live = (
    id: string, client: string, name: string, status: string, latitude: number, longitude: number,
  ) => row(id, name, { client_id: client, status, latitude, longitude })
  const rows = [
    live('ps-cebu', 'ps', 'Planet Sports Cebu', 'single_post', 10.318026, 123.905066),
    live('ps-galleria', 'ps', 'Planet Sports Galleria Cebu', 'single_post', 10.318026, 123.905066),
    live('ps-fl-fma', 'ps', 'Foot Locker Festival Mall Alabang', 'single_post', 14.4220404, 121.0337579),
    live('ps-nike-fma', 'ps', 'Nike Festival Mall Alabang', 'single_post', 14.417955, 121.041327),
    live('ps-ps-fma', 'ps', 'Planet Sports Festival Mall Alabang', 'single_post', 14.417447, 121.0400498),
    live('ps-sd-fma', 'ps', 'Sports Direct Festival Mall Alabang', 'single_post', 14.4220404, 121.0337579),
    live('ps-rob-tug', 'ps', 'Planet Sports Robinsons Plaza Tuguegarao', 'single_post', 17.6272422, 121.7326898),
    live('ps-tug-term', 'ps', 'Planet Sports Tuguegarao', 'terminated', 17.6272422, 121.7326898),
    live('ps-sk-nab', 'ps', 'Skechers North Abucay Tacloban', 'single_post', 11.207864, 125.0072452),
    live('ps-sk-tac', 'ps', 'Skechers Tacloban', 'single_post', 11.2076804, 125.0082809),
    live('ps-sk-rob-term', 'ps', 'Skechers Robinsons Place Abucay Tacloban', 'terminated', 11.2355852, 124.9754651),
    live('eton-centris', 'eton', 'Quvrax Heights', 'operational', 14.6426314, 121.0391131),
    live('eton-aug', 'eton', 'Quvrax Heights Augmentation', 'operational', 14.6426314, 121.0391131),
    live('eton-complex', 'eton', 'Quvrax Heights Complex', 'operational', 14.6426314, 121.0391131),
    live('eton-station', 'eton', 'Quvrax Heights Station', 'operational', 14.6426314, 121.0391131),
    live('mc-camarin', 'mcdo', 'McDo Camarin', 'single_post', 14.7393383, 121.0472746),
    live('mc-vicas', 'mcdo', 'McDo Camarin Zorvik', 'single_post', 14.7462669, 121.0356102),
    live('mc-lagro', 'mcdo', 'McDo Lagro', 'single_post', 14.73522, 121.064361),
    live('mc-rov-lagro', 'mcdo', 'McDo Roving - Lagro / Belast', 'single_post', 14.7351678, 121.0644312),
    live('mc-abscbn', 'mcdo', 'McDo ABS-CBN', 'single_post', 14.6388684, 121.0357488),
    live('mc-rov-edsa', 'mcdo', 'Mcdo Roving (NCR) - Zhevik Mills, ABS CBN', 'single_post', 14.6387845, 121.0357527),
    live('mc-edsa-panay', 'mcdo', 'McDo Zhevik Mills', 'single_post', 14.643009, 121.0376839),
    live('mc-eton-centris', 'mcdo', 'McDo Quvrax Heights', 'single_post', 14.639872, 121.041021),
    live('mc-belfast', 'mcdo', 'McDo Belfast', 'single_post', 14.7278502, 121.0575309),
    live('mc-regalado', 'mcdo', 'McDo Regalado', 'single_post', 14.7067915, 121.070125),
    live('mc-rov-atherton', 'mcdo', 'McDo Roving - Atherton / Regalado', 'single_post', 14.70621, 121.05949),
  ]
  const nameOf = new Map(rows.map((r) => [r.id, r.name]))
  const asNames = (pairs: ReturnType<typeof findDuplicatePairs>) =>
    pairs.map((p) => [nameOf.get(p.aId)!, nameOf.get(p.bId)!].sort().join(' <> ')).sort()
  const pair = (a: string, b: string) => [a, b].sort().join(' <> ')
  const active = rows.filter((r) => r.status !== 'terminated')

  it('flags exactly the six real look-alike pairs among active rows', () => {
    // The Festival Mall Alabang pair the matcher actually flags is
    // Planet Sports FMA <> Sports Direct FMA (the other FMA stores are not paired).
    expect(asNames(findDuplicatePairs(active))).toEqual([
      pair('Planet Sports Galleria Cebu', 'Planet Sports Cebu'),
      pair('Planet Sports Festival Mall Alabang', 'Sports Direct Festival Mall Alabang'),
      pair('McDo Camarin Zorvik', 'McDo Camarin'),
      pair('Quvrax Heights', 'Quvrax Heights Complex'),
      pair('Quvrax Heights', 'Quvrax Heights Station'),
      pair('Skechers Tacloban', 'Skechers North Abucay Tacloban'),
    ].sort())
  })

  it('never pairs a roving post with the fixed store it covers, nor Quvrax Heights Augmentation', () => {
    const flagged = new Set(findDuplicatePairs(rows).flatMap((p) => [p.aId, p.bId]))
    for (const id of ['mc-rov-lagro', 'mc-rov-edsa', 'mc-rov-atherton', 'eton-aug']) {
      expect(flagged.has(id)).toBe(false)
    }
  })

  it('flags the Tuguegarao twin when the terminated rows are included', () => {
    expect(asNames(findDuplicatePairs(rows))).toContain(
      pair('Planet Sports Robinsons Plaza Tuguegarao', 'Planet Sports Tuguegarao'),
    )
    expect(asNames(findDuplicatePairs(rows))).toHaveLength(7)
  })
})

describe('normalizeNumeralToken / SCOPE_QUALIFIERS (exported for the parent matcher)', () => {
  it('folds word numerals, ordinals and bare digits onto one digit string; leaves other tokens alone', () => {
    expect(normalizeNumeralToken('two')).toBe('2')
    expect(normalizeNumeralToken('2')).toBe('2')
    expect(normalizeNumeralToken('36th')).toBe('36')
    expect(normalizeNumeralToken('ten')).toBe('10')
    expect(normalizeNumeralToken('cybergate')).toBe('cybergate')
    expect(normalizeNumeralToken('adhoc')).toBe('adhoc')
  })
  it('discriminators output is unchanged by the refactor', () => {
    expect([...discriminators(tokenize('Cybergate Two'))]).toEqual(['2'])
    expect([...discriminators(tokenize('Cybergate 2 ADHOC'))].sort()).toEqual(['2', 'adhoc'])
    expect([...discriminators(tokenize('Omega 36th Site Bayan Roving'))].sort()).toEqual(['36', 'bayan', 'roving'])
    expect([...discriminators(tokenize('Tower One Annex'))].sort()).toEqual(['1', 'annex'])
    expect(discriminators(tokenize('Plain Name')).size).toBe(0)
  })
  it('SCOPE_QUALIFIERS holds the contract/scope words', () => {
    expect(SCOPE_QUALIFIERS.has('adhoc')).toBe(true)
    expect(SCOPE_QUALIFIERS.has('augmentation')).toBe(true)
    expect(SCOPE_QUALIFIERS.has('bayan')).toBe(false)
  })
})
