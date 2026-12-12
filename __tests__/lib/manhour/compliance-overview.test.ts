// __tests__/lib/manhour/compliance-overview.test.ts
// Tests cover the pure shaping helpers in lib/manhour/compliance-overview.ts.
// The DB-calling buildComplianceOverview function is NOT tested here.

import { describe, it, expect } from 'vitest'
import {
  SEVERITY_WEIGHT,
  severityScore,
  topFlaggedByWeight,
  topRegressingMovers,
} from '@/lib/manhour/compliance-overview'
import type { OverviewRow } from '@/lib/manhour/single-post-recon'
import type { Mover } from '@/lib/manhour/crosscheck-trend'

// ---------------------------------------------------------------------------
// severityScore
// ---------------------------------------------------------------------------
describe('severityScore', () => {
  it('returns 0 for a row with no flags', () => {
    const row: OverviewRow = {
      detachment_id: 'det-1',
      detachment_name: 'Alpha',
      client_name: null,
      total: 0,
      byFlag: {},
    }
    expect(severityScore(row)).toBe(0)
  })

  it('weights high=3, medium=2, low=1', () => {
    // unbacked_dtr is 'high' → 3 each; 2 instances = 6
    // mismatch is 'medium' → 2 each; 3 instances = 6
    // shift_mismatch is 'low' → 1 each; 4 instances = 4
    // total = 16
    const row: OverviewRow = {
      detachment_id: 'det-2',
      detachment_name: 'Bravo',
      client_name: null,
      total: 9,
      byFlag: {
        unbacked_dtr: 2,    // high × 2 = 6
        mismatch: 3,        // medium × 3 = 6
        shift_mismatch: 4,  // low × 4 = 4
      },
    }
    expect(severityScore(row)).toBe(16)
  })

  it('handles a single flag correctly', () => {
    const row: OverviewRow = {
      detachment_id: 'det-3',
      detachment_name: 'Charlie',
      client_name: null,
      total: 1,
      byFlag: { tamper_risk: 1 }, // high → 3
    }
    expect(severityScore(row)).toBe(3)
  })

  it('skips zero-count flags', () => {
    const row: OverviewRow = {
      detachment_id: 'det-4',
      detachment_name: 'Delta',
      client_name: null,
      total: 1,
      byFlag: { mismatch: 1, missing_start: 0 },
    }
    // mismatch medium × 1 = 2; missing_start 0 = no contribution
    expect(severityScore(row)).toBe(2)
  })
})

// ---------------------------------------------------------------------------
// topFlaggedByWeight
// ---------------------------------------------------------------------------
describe('topFlaggedByWeight', () => {
  const makeRow = (id: string, name: string, byFlag: OverviewRow['byFlag'], total: number): OverviewRow => ({
    detachment_id: id,
    detachment_name: name,
    client_name: null,
    total,
    byFlag,
  })

  it('returns empty array for empty input', () => {
    expect(topFlaggedByWeight([], 5)).toEqual([])
  })

  it('returns at most n rows', () => {
    const rows = [
      makeRow('a', 'Alpha', { unbacked_dtr: 1 }, 1),
      makeRow('b', 'Bravo', { mismatch: 2 }, 2),
      makeRow('c', 'Charlie', { shift_mismatch: 3 }, 3),
      makeRow('d', 'Delta', { tamper_risk: 2 }, 2),
      makeRow('e', 'Echo', { mismatch: 1 }, 1),
      makeRow('f', 'Foxtrot', { unbacked_dtr: 3 }, 3),
    ]
    const top3 = topFlaggedByWeight(rows, 3)
    expect(top3).toHaveLength(3)
  })

  it('sorts by descending severity score', () => {
    // f: unbacked_dtr (high) × 3 = 9
    // a: unbacked_dtr (high) × 1 = 3; mismatch (medium) × 1 = 2 → 5
    // b: mismatch (medium) × 2 = 4
    // c: shift_mismatch (low) × 3 = 3
    const rows = [
      makeRow('c', 'Charlie', { shift_mismatch: 3 }, 3),            // score 3
      makeRow('b', 'Bravo', { mismatch: 2 }, 2),                    // score 4
      makeRow('a', 'Alpha', { unbacked_dtr: 1, mismatch: 1 }, 2),  // score 5
      makeRow('f', 'Foxtrot', { unbacked_dtr: 3 }, 3),              // score 9
    ]
    const top4 = topFlaggedByWeight(rows, 4)
    expect(top4.map((r) => r.detachment_id)).toEqual(['f', 'a', 'b', 'c'])
  })

  it('does not mutate the input array', () => {
    const rows = [
      makeRow('a', 'Alpha', { unbacked_dtr: 1 }, 1),
      makeRow('b', 'Bravo', { mismatch: 1 }, 1),
    ]
    const copy = [...rows]
    topFlaggedByWeight(rows, 2)
    expect(rows[0].detachment_id).toBe(copy[0].detachment_id)
    expect(rows[1].detachment_id).toBe(copy[1].detachment_id)
  })

  it('returns fewer than n when input is smaller', () => {
    const rows = [makeRow('a', 'Alpha', { mismatch: 1 }, 1)]
    expect(topFlaggedByWeight(rows, 5)).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// topRegressingMovers
// ---------------------------------------------------------------------------
describe('topRegressingMovers', () => {
  const makeMover = (groupKey: string, label: string, delta: number): Mover => ({
    groupKey,
    label,
    prev: 0,
    latest: delta,
    delta,
    sparkline: [],
  })

  it('returns empty array for empty input', () => {
    expect(topRegressingMovers([], 5)).toEqual([])
  })

  it('returns at most n movers', () => {
    const movers = [
      makeMover('a', 'Alpha', 10),
      makeMover('b', 'Bravo', 8),
      makeMover('c', 'Charlie', 6),
      makeMover('d', 'Delta', 4),
    ]
    expect(topRegressingMovers(movers, 2)).toHaveLength(2)
  })

  it('preserves the order passed in (caller is expected to pass sorted list)', () => {
    // computeMovers already sorts desc by delta; topRegressingMovers just slices
    const movers = [
      makeMover('a', 'Alpha', 15),
      makeMover('b', 'Bravo', 10),
      makeMover('c', 'Charlie', 5),
    ]
    const top2 = topRegressingMovers(movers, 2)
    expect(top2.map((m) => m.groupKey)).toEqual(['a', 'b'])
  })

  it('returns fewer than n when input is smaller', () => {
    const movers = [makeMover('x', 'X', 3)]
    expect(topRegressingMovers(movers, 5)).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// SEVERITY_WEIGHT constant
// ---------------------------------------------------------------------------
describe('SEVERITY_WEIGHT', () => {
  it('has the expected weights', () => {
    expect(SEVERITY_WEIGHT.high).toBe(3)
    expect(SEVERITY_WEIGHT.medium).toBe(2)
    expect(SEVERITY_WEIGHT.low).toBe(1)
  })
})
