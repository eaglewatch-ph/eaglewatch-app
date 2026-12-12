import { describe, expect, it } from 'vitest'
import { buildStatsCsv } from '../export'
import { computeTerritoryStats } from '../stats'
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
