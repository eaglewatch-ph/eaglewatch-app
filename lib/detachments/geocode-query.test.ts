import { describe, it, expect } from 'vitest'
import {
  buildGeocodeQuery,
  buildPlacesQuery,
  normalizeBrand,
  placesResultMatches,
  isUngeocodable,
  mapGoogleLocationType,
} from './geocode-query'

describe('buildGeocodeQuery', () => {
  it('uses the street address when present and always suffixes Philippines', () => {
    expect(buildGeocodeQuery({
      name: 'Deltawood', address_1: '1320, El Camino Real, Pantoc, Meycauayan',
      city: 'Bulacan', area: 'Luzon',
    })).toBe('1320, El Camino Real, Pantoc, Meycauayan, Bulacan, Philippines')
  })

  it('does not duplicate the city when address_1 already contains it', () => {
    expect(buildGeocodeQuery({
      name: 'McDo Store 122', address_1: 'Store 122 Corner Roces Avenue Quezon City',
      city: 'Quezon City', area: 'NCR',
    })).toBe('Store 122 Corner Roces Avenue Quezon City, Philippines')
  })

  it('strips trailing ", None" / " None" / ", ," junk markers', () => {
    expect(buildGeocodeQuery({
      name: 'Stresa Place', address_1: 'Zamora St., Mabini City (near Zamora Elem School) , None',
      city: 'Unknown', area: 'Luzon',
    })).toBe('Zamora St., Mabini City (near Zamora Elem School), Philippines')
  })

  it('falls back to name + city when there is no street address', () => {
    expect(buildGeocodeQuery({
      name: 'Planet Sports Trinoma', address_1: null, city: 'Quezon City', area: 'NCR',
    })).toBe('Planet Sports Trinoma, Quezon City, Philippines')
  })

  it('drops a city literally equal to "Unknown"', () => {
    expect(buildGeocodeQuery({
      name: 'Aboitiz Jebsen', address_1: null, city: 'Unknown', area: 'Luzon',
    })).toBe('Aboitiz Jebsen, Philippines')
  })
})

describe('isUngeocodable', () => {
  it('flags roving/mobile posts with no street address', () => {
    expect(isUngeocodable({ name: 'Mcdo Roving (NCR) - Banawe, Quezon Ave', address_1: null, city: 'Quezon', area: 'NCR' })).toBe(true)
    expect(isUngeocodable({ name: 'Reliever Pool', address_1: null, city: 'Makati', area: 'NCR' })).toBe(true)
  })

  it('does NOT flag a roving-named site that has a real street address', () => {
    expect(isUngeocodable({ name: 'Mobile Patrol HQ', address_1: '123 Real St, Makati', city: 'Makati', area: 'NCR' })).toBe(false)
  })

  it('does not flag a normal fixed post', () => {
    expect(isUngeocodable({ name: 'Planet Sports Trinoma', address_1: null, city: 'Quezon City', area: 'NCR' })).toBe(false)
  })
})

describe('normalizeBrand', () => {
  it('expands a leading Mcdo / McDo token to "McDonald\'s"', () => {
    expect(normalizeBrand('Mcdo Apalit')).toBe("McDonald's Apalit")
    expect(normalizeBrand('McDo ABS-CBN')).toBe("McDonald's ABS-CBN")
    expect(normalizeBrand('Mcdo 7th Ave. Caloocan')).toBe("McDonald's 7th Ave. Caloocan")
    expect(normalizeBrand('MCDO Bamban')).toBe("McDonald's Bamban")
  })

  it('only matches the brand as a whole leading token', () => {
    // "Mcdonalds" already spelled out — left as-is (no double-expand)
    expect(normalizeBrand("McDonald's Bocaue")).toBe("McDonald's Bocaue")
    // not at the start → untouched
    expect(normalizeBrand('New Mcdo Place')).toBe('New Mcdo Place')
    // a word that merely starts with "mcdo" is not the brand token
    expect(normalizeBrand('Mcdonaldland Park')).toBe('Mcdonaldland Park')
  })

  it('leaves non-McDo names unchanged', () => {
    expect(normalizeBrand('Foot Locker Trinoma')).toBe('Foot Locker Trinoma')
    expect(normalizeBrand('Inoza Tower')).toBe('Inoza Tower')
  })
})

describe('buildPlacesQuery', () => {
  it('leads with the (brand-normalized) name and appends city + Philippines', () => {
    expect(buildPlacesQuery({
      name: 'Mcdo Apalit', address_1: null, city: 'Pampanga', area: 'Luzon',
    })).toBe("McDonald's Apalit, Pampanga, Philippines")
  })

  it('uses the name even when a street address exists (Places is establishment-first)', () => {
    expect(buildPlacesQuery({
      name: 'Inoza Tower', address_1: '40th Street , Dalisay City', city: 'Taguig', area: 'NCR',
    })).toBe('Inoza Tower, Taguig, Philippines')
  })

  it('does not duplicate the city when the name already contains it', () => {
    expect(buildPlacesQuery({
      name: 'Foot Locker SM Iloilo', address_1: null, city: 'Iloilo', area: 'Visayas',
    })).toBe('Foot Locker SM Iloilo, Philippines')
  })

  it('drops a missing / "Unknown" city', () => {
    expect(buildPlacesQuery({
      name: 'Eton WestEnd Square', address_1: null, city: 'Unknown', area: 'NCR',
    })).toBe('Eton WestEnd Square, Philippines')
    expect(buildPlacesQuery({
      name: 'Mactan Newtown', address_1: null, city: null, area: 'Visayas',
    })).toBe('Mactan Newtown, Philippines')
  })
})

describe('placesResultMatches', () => {
  // The guard matches the detachment's city / distinctive name tokens against the
  // result's formatted ADDRESS only — never the result's establishment name, so a
  // same-named business in the wrong place can't masquerade as a confident hit.
  it('accepts when the city appears in the result address', () => {
    expect(placesResultMatches(
      { name: 'Mcdo Apalit', city: 'Pampanga' },
      'MacArthur Highway, Paligui, Apalit, Pampanga',
    )).toBe(true)
  })

  it('accepts when a distinctive name token appears even if the DB city is wrong', () => {
    // DB tagged the wrong city ("Cubao"), but "Caloocan" from the name localizes it.
    expect(placesResultMatches(
      { name: 'Mcdo 7th Ave. Caloocan', city: 'Cubao' },
      'A. Mabini, Caloocan, Metro Manila',
    )).toBe(true)
  })

  it('rejects a same-brand result in the wrong place (no shared locality token)', () => {
    // A "Majestic" hotel in Manila must NOT satisfy a Cavite solar site: the only
    // shared word ("majestic") is the establishment identity, which lives in the
    // result NAME — not its address — so it does not count.
    expect(placesResultMatches(
      { name: 'Majestic Solar', city: 'Cavite' },
      'A. Mabini Street, Ermita, Manila',
    )).toBe(false)
  })

  it('ignores brand/generic words when looking for a distinctive token', () => {
    // "Apalit" (the locality) is absent from a Tanglaw result; brand word "mcdo" is
    // generic and never localizes → reject.
    expect(placesResultMatches(
      { name: 'Mcdo Apalit', city: 'Pampanga' },
      'Araneta Center, Tanglaw, Dalisay City',
    )).toBe(false)
  })

  it('matches case-insensitively and tolerates punctuation', () => {
    expect(placesResultMatches(
      { name: 'Foot Locker Trinoma', city: 'Quezon City' },
      'TriNoma Mall, EDSA, Quezon City',
    )).toBe(true)
  })
})

describe('mapGoogleLocationType', () => {
  it('maps Google location_type to our precision enum', () => {
    expect(mapGoogleLocationType('ROOFTOP')).toBe('rooftop')
    expect(mapGoogleLocationType('RANGE_INTERPOLATED')).toBe('range')
    expect(mapGoogleLocationType('GEOMETRIC_CENTER')).toBe('approximate')
    expect(mapGoogleLocationType('APPROXIMATE')).toBe('approximate')
    expect(mapGoogleLocationType('SOMETHING_NEW')).toBe('approximate')
    expect(mapGoogleLocationType(undefined)).toBe('approximate')
  })
})
