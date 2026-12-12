import { describe, it, expect } from 'vitest'
import { aggregateTravelByDetachment, deriveTravelStats, median, LEADERBOARD_MIN_GUARDS } from './travel-stats'
import type { TravelStatRow } from './travel-stats'

function row(over: Partial<TravelStatRow> = {}): TravelStatRow {
  return {
    grade: 'B',
    effectiveMinutes: 45,
    verification: 'consistent',
    detachmentId: 'det-1',
    detachmentName: 'Alpha Site',
    transportModes: ['Jeep'],
    computedSource: 'estimated',
    routablePrecise: false,
    ...over,
  }
}

describe('median', () => {
  it('averages the middle pair on an even count', () => {
    expect(median([10, 20, 30, 40])).toBe(25)
  })
  it('takes the middle on an odd count', () => {
    expect(median([30, 10, 20])).toBe(20)
  })
  it('is null on an empty list', () => {
    expect(median([])).toBeNull()
  })
})

describe('deriveTravelStats — counts', () => {
  it('counts flagged, graded and ungraded', () => {
    const stats = deriveTravelStats([
      row({ verification: 'flagged' }),
      row({ verification: 'consistent' }),
      row({ grade: null, effectiveMinutes: null, verification: 'unverifiable' }),
    ])
    expect(stats.totalCount).toBe(3)
    expect(stats.flaggedCount).toBe(1)
    expect(stats.gradedCount).toBe(2)
    expect(stats.ungradedCount).toBe(1)
  })

  it('reports coverage as the graded share of all rows', () => {
    const stats = deriveTravelStats([
      row(), row(), row(), row({ grade: null, effectiveMinutes: null, verification: 'unverifiable' }),
    ])
    expect(stats.coveragePct).toBe(75)
  })

  it('is all zeroes and null median on an empty set', () => {
    const stats = deriveTravelStats([])
    expect(stats.totalCount).toBe(0)
    expect(stats.coveragePct).toBe(0)
    expect(stats.medianMinutes).toBeNull()
    expect(stats.agreementPct).toBeNull()
    expect(stats.distribution).toHaveLength(6)
    expect(stats.distribution.every((d) => d.count === 0)).toBe(true)
  })
})

describe('deriveTravelStats — median and long-commute share', () => {
  it('takes the median of effective minutes among graded rows only', () => {
    const stats = deriveTravelStats([
      row({ effectiveMinutes: 20 }),
      row({ effectiveMinutes: 40 }),
      row({ effectiveMinutes: 60 }),
      row({ grade: null, effectiveMinutes: null, verification: 'unverifiable' }),
    ])
    expect(stats.medianMinutes).toBe(40)
  })

  it('counts E and F as the long-commute share of graded rows', () => {
    const stats = deriveTravelStats([
      row({ grade: 'A', effectiveMinutes: 20 }),
      row({ grade: 'E', effectiveMinutes: 150 }),
      row({ grade: 'F', effectiveMinutes: 300 }),
      row({ grade: 'B', effectiveMinutes: 50 }),
    ])
    expect(stats.longCommutePct).toBe(50)
  })
})

describe('deriveTravelStats — agreement %', () => {
  it('is the consistent share of verifiable rows only', () => {
    const stats = deriveTravelStats([
      row({ verification: 'consistent' }),
      row({ verification: 'consistent' }),
      row({ verification: 'consistent' }),
      row({ verification: 'flagged' }),
      // these must NOT enter the denominator
      row({ verification: 'unverifiable' }),
      row({ verification: 'computed_only' }),
      row({ verification: 'admin_verified' }),
    ])
    expect(stats.agreementPct).toBe(75)
  })

  it('is null when nothing is verifiable', () => {
    const stats = deriveTravelStats([row({ verification: 'unverifiable' })])
    expect(stats.agreementPct).toBeNull()
  })
})

describe('deriveTravelStats — distribution', () => {
  it('returns all six bands in order with percentages of graded rows', () => {
    const stats = deriveTravelStats([
      row({ grade: 'A', effectiveMinutes: 10 }),
      row({ grade: 'A', effectiveMinutes: 20 }),
      row({ grade: 'C', effectiveMinutes: 80 }),
      row({ grade: null, effectiveMinutes: null, verification: 'unverifiable' }),
    ])
    expect(stats.distribution.map((d) => d.grade)).toEqual(['A', 'B', 'C', 'D', 'E', 'F'])
    expect(stats.distribution.find((d) => d.grade === 'A')).toMatchObject({ count: 2, pct: 67 })
    expect(stats.distribution.find((d) => d.grade === 'C')).toMatchObject({ count: 1, pct: 33 })
    expect(stats.distribution.find((d) => d.grade === 'B')).toMatchObject({ count: 0, pct: 0 })
  })
})

describe('deriveTravelStats — leaderboard', () => {
  const many = (n: number, detId: string, name: string, minutes: number) =>
    Array.from({ length: n }, () =>
      row({ detachmentId: detId, detachmentName: name, effectiveMinutes: minutes, grade: 'E' }))

  it('hides detachments below the minimum graded-guard threshold', () => {
    expect(LEADERBOARD_MIN_GUARDS).toBe(5)
    const stats = deriveTravelStats([
      ...many(5, 'det-1', 'Alpha Site', 200),
      ...many(4, 'det-2', 'Bravo Site', 300),   // 4 < 5 -> excluded
    ])
    expect(stats.leaderboard.map((l) => l.detachmentId)).toEqual(['det-1'])
  })

  it('sorts by median travel descending and caps at five rows', () => {
    const stats = deriveTravelStats([
      ...many(5, 'det-1', 'Alpha', 100),
      ...many(5, 'det-2', 'Bravo', 300),
      ...many(5, 'det-3', 'Charlie', 200),
      ...many(5, 'det-4', 'Delta', 250),
      ...many(5, 'det-5', 'Echo', 150),
      ...many(5, 'det-6', 'Foxtrot', 50),
    ])
    expect(stats.leaderboard).toHaveLength(5)
    expect(stats.leaderboard.map((l) => l.detachmentName))
      .toEqual(['Bravo', 'Delta', 'Charlie', 'Echo', 'Alpha'])
    expect(stats.leaderboard[0]).toMatchObject({ guardCount: 5, medianMinutes: 300, longSharePct: 100 })
  })

  it('ignores ungraded rows and rows with no detachment', () => {
    const stats = deriveTravelStats([
      ...many(5, 'det-1', 'Alpha', 200),
      row({ detachmentId: null, detachmentName: null }),
      row({ detachmentId: 'det-1', detachmentName: 'Alpha', grade: null, effectiveMinutes: null, verification: 'unverifiable' }),
    ])
    expect(stats.leaderboard[0].guardCount).toBe(5)
  })
})

describe('deriveTravelStats — transport mix', () => {
  it('counts each mode once per row and buckets by band', () => {
    const stats = deriveTravelStats([
      row({ transportModes: ['Jeep'], grade: 'A' }),
      row({ transportModes: ['Jeep'], grade: 'E' }),
      row({ transportModes: ['Walking', 'Jeep'], grade: 'A' }),
      row({ transportModes: [], grade: 'B' }),
    ])
    const jeep = stats.transportMix.find((m) => m.mode === 'Jeep')
    expect(jeep).toBeDefined()
    expect(jeep!.count).toBe(3)
    expect(jeep!.bands.A).toBe(2)
    expect(jeep!.bands.E).toBe(1)
    expect(stats.transportMix.find((m) => m.mode === 'Walking')!.count).toBe(1)
    expect(stats.transportMix.some((m) => m.mode === 'Jeep')).toBe(true)
  })

  it('sorts modes by descending count', () => {
    const stats = deriveTravelStats([
      row({ transportModes: ['Jeep'] }), row({ transportModes: ['Jeep'] }),
      row({ transportModes: ['Bicycle'] }),
    ])
    expect(stats.transportMix[0].mode).toBe('Jeep')
  })

  it('excludes rows with no declared mode', () => {
    const stats = deriveTravelStats([row({ transportModes: [] })])
    expect(stats.transportMix).toEqual([])
  })
})

describe('deriveTravelStats — address-fix counts', () => {
  it('is an all-zero record with all five category keys on an empty set', () => {
    const stats = deriveTravelStats([])
    expect(stats.addressFixCounts).toEqual({
      never_geocoded: 0, no_city: 0, province_as_city: 0, unresolvable: 0, dismissed: 0,
    })
  })

  it('buckets a mix of categories correctly', () => {
    const stats = deriveTravelStats([
      row({ addressFixCategory: 'province_as_city' }),
      row({ addressFixCategory: 'province_as_city' }),
      row({ addressFixCategory: 'never_geocoded' }),
      row({ addressFixCategory: 'dismissed' }),
    ])
    expect(stats.addressFixCounts).toEqual({
      never_geocoded: 1, no_city: 0, province_as_city: 2, unresolvable: 0, dismissed: 1,
    })
  })

  it('counts rows with undefined or null addressFixCategory in NO bucket', () => {
    const stats = deriveTravelStats([
      row({ addressFixCategory: undefined }),
      row({ addressFixCategory: null }),
      row(), // addressFixCategory omitted entirely
    ])
    expect(stats.addressFixCounts).toEqual({
      never_geocoded: 0, no_city: 0, province_as_city: 0, unresolvable: 0, dismissed: 0,
    })
  })
})

describe('aggregateTravelByDetachment', () => {
  // detRow (not `row`) — the file-level row(over) helper has a different, object-based signature
  const detRow = (detachmentId: string | null, grade: 'A'|'B'|'C'|'D'|'E'|'F'|null, effectiveMinutes: number | null): TravelStatRow => ({
    grade, effectiveMinutes, verification: 'computed_only', detachmentId, detachmentName: detachmentId ? `Det ${detachmentId}` : null, transportModes: [],
    computedSource: 'estimated', routablePrecise: false,
  })
  it('returns EVERY detachment (no min-guard filter, no top-N slice), sorted by median desc', () => {
    const entries = aggregateTravelByDetachment([
      detRow('a', 'E', 150), detRow('a', 'A', 20),   // median 85
      detRow('b', 'F', 300),                      // 1 guard — still included
    ])
    expect(entries.map((e) => e.detachmentId)).toEqual(['b', 'a'])
    expect(entries[0]).toEqual({ detachmentId: 'b', detachmentName: 'Det b', guardCount: 1, medianMinutes: 300, longSharePct: 100 })
    expect(entries[1].medianMinutes).toBe(85)
  })
  it('skips ungraded rows and null detachments', () => {
    const entries = aggregateTravelByDetachment([detRow('a', null, null), detRow(null, 'A', 10)])
    expect(entries).toHaveLength(0)
  })
  it('leaderboard = aggregate filtered to >= LEADERBOARD_MIN_GUARDS, top LEADERBOARD_SIZE', () => {
    const five = Array.from({ length: 5 }, () => detRow('big', 'C', 80))
    const stats = deriveTravelStats([...five, detRow('small', 'F', 400)])
    expect(stats.leaderboard.map((e) => e.detachmentId)).toEqual(['big'])  // 'small' has 1 < 5 guards
    const agg = aggregateTravelByDetachment([...five, detRow('small', 'F', 400)])
    expect(agg.map((e) => e.detachmentId)).toEqual(['small', 'big'])       // aggregate keeps it
  })
})
