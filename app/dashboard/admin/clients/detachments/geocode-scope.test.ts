import { describe, it, expect } from 'vitest'
import { filterByScope, type ScopeRow } from './geocode-scope'

const row = (o: Partial<ScopeRow>): ScopeRow =>
  ({ latitude: 14.5, geocode_stale: false, geocode_precision: 'rooftop', ...o })

describe('filterByScope', () => {
  const rows: ScopeRow[] = [
    row({ latitude: null, geocode_precision: null }),                 // unmapped
    row({ geocode_precision: 'approximate' }),                        // imprecise (has coords)
    row({ geocode_stale: true }),                                     // stale
    row({ geocode_precision: 'rooftop' }),                            // precise
  ]
  it("'unmapped' keeps only rows with no coordinates", () => {
    const out = filterByScope(rows, 'unmapped')
    expect(out).toHaveLength(1)
    expect(out[0].latitude).toBeNull()
  })
  it("'imprecise' keeps non-precise rows (approximate / stale / unmapped)", () => {
    expect(filterByScope(rows, 'imprecise')).toHaveLength(3)
  })
  it("'stale' keeps only stale rows", () => {
    expect(filterByScope(rows, 'stale')).toHaveLength(1)
  })
  it("'attention' keeps unmapped or stale", () => {
    expect(filterByScope(rows, 'attention')).toHaveLength(2)
  })
  it("'all' keeps everything", () => {
    expect(filterByScope(rows, 'all')).toHaveLength(4)
  })
})
