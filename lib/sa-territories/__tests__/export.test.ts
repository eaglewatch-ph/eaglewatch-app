import { describe, expect, it } from 'vitest'
import { buildStatsCsv } from '../export'
import { computeTerritoryStats } from '../stats'
import { TERRITORY_CLIENTS } from '../clients'
import type { SaGroup } from '../store-list'
import type { ClassifiedStore, StoreAssignee, TerritorySa } from '../types'

let n = 0
const cs = (assignee: StoreAssignee, area: string | null, review = false): ClassifiedStore => {
  n += 1
  return {
    assignee,
    store: {
      detachmentId: `d${n}`, name: `Secret Store ${n}`, storeCode: null, status: 'operational',
      lat: 14.5, lng: 121.25, area, city: null, storeRegion: null, saEmployeeIds: [],
      needsReview: review, needsReviewReason: review ? 'x' : null,
    },
  }
}
const sas: TerritorySa[] = [
  { employeeId: 'a', name: 'Ana', employeeType: 'sa', home: { lat: 14, lng: 121, approximate: false } },
  { employeeId: 'b', name: 'Ben', employeeType: 'sa', home: null },
]

describe('buildStatsCsv', () => {
  const stats = computeTerritoryStats({
    stores: [
      cs({ kind: 'sa', employeeId: 'a' }, 'Luzon'),
      cs({ kind: 'sa', employeeId: 'b' }, 'NCR'),
      cs({ kind: 'unassigned' }, null),
      cs({ kind: 'needs_review' }, 'Luzon', true),
    ],
    sas,
  })
  const csv = buildStatsCsv(stats)

  it('has one column per region plus unassigned, review and total rows', () => {
    expect(csv.columns).toEqual([
      'SA', 'Stores', 'Luzon', 'NCR', 'No region', 'Average km from home', 'Farthest km from home',
    ])
    expect(csv.rows.map((r) => r.SA)).toEqual(['Ana', 'Ben', 'Unassigned', 'Needs review', 'Total'])
    expect(csv.rows[0]).toMatchObject({ Stores: 1, Luzon: 1, NCR: 0 })
    expect(csv.rows[4]).toMatchObject({ Stores: 4, Luzon: 2, NCR: 1, 'No region': 1 })
  })

  it('leaves km empty when the SA home is unknown and never carries coordinates or store names', () => {
    expect(csv.rows[1]['Average km from home']).toBe('')
    expect(csv.rows[0]['Average km from home']).not.toBe('')
    const text = JSON.stringify(csv)
    expect(text).not.toContain('Secret Store')
    expect(text).not.toContain('121.25')
  })
})

// The SA totals file: the roll-up columns must follow today's (sheets read by position), be absent rather than 0 when the
// hours could not load, and keep a store the map does not have.
describe('buildStatsCsv with roll-up totals', () => {
  const stats = computeTerritoryStats({ stores: [cs({ kind: 'sa', employeeId: 'a' }, 'NCR')], sas })
  const totals = (n: number | null) => ({ stores: 1, dayPosts: n, nightPosts: n, manHours: n, relievers: n, unfilled: n, dqCount: n })
  const group = (key: string, n: number | null) => ({ key, totals: totals(n), byRegion: { Luzon: 1 } }) as unknown as SaGroup

  it('appends the totals and a "Not in territories" row that Total includes', () => {
    const csv = buildStatsCsv(stats, { client: TERRITORY_CLIENTS.mcdo, groups: [group('a', 2), group('not_in_territories', 3)] })
    expect(csv.columns.slice(0, 5)).toEqual(['SA', 'Stores', 'Luzon', 'NCR', 'Average km from home'])
    expect(csv.columns.slice(6)).toEqual([
      'Day posts', 'Night posts', 'Scheduled man-hours per day', 'Relievers', 'Unfilled posts (roster)', 'To fix',
    ])
    expect(csv.rows.map((r) => r.SA)).toContain('Not in territories')
    expect(csv.rows.at(-1)).toMatchObject({ SA: 'Total', Stores: 2, 'Unfilled posts (roster)': 5 })
  })

  it('keeps today\'s columns when the roll-up is missing, and Planet Sports has no night column', () => {
    const missing = buildStatsCsv(stats, { client: TERRITORY_CLIENTS.mcdo, groups: [group('a', null)] })
    expect(missing.columns).toEqual(buildStatsCsv(stats).columns)
    // One incomplete group must not drop the stores listed outside territories from the file.
    const partial = buildStatsCsv(stats, { client: TERRITORY_CLIENTS.mcdo, groups: [group('a', null), group('not_in_territories', 3)] })
    expect(partial.rows.map((r) => r.SA)).toContain('Not in territories')
    const ps = buildStatsCsv(stats, { client: TERRITORY_CLIENTS.planet_sports, groups: [group('a', 1)] })
    expect(ps.columns).not.toContain('Night posts')
    expect(ps.columns).toContain('Authorized man-hours per day')
  })
})
