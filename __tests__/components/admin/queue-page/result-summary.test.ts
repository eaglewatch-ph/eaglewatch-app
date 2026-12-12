import { describe, it, expect } from 'vitest'
import { buildResultSummary, type ActiveFilter } from '@/components/admin/queue-page/result-summary'

describe('buildResultSummary', () => {
  it('sums section totals into the filtered total', () => {
    const r = buildResultSummary({ sectionTotals: [1860, 24, 135], activeFilters: [] })
    expect(r.total).toBe(2019)
    expect(r.chips).toEqual([])
    expect(r.hasActiveFilters).toBe(false)
  })

  it('passes active filters through as removable chips and flags them', () => {
    const filters: ActiveFilter[] = [
      { key: 'status', label: 'Active', clearHref: '?' },
      { key: 'det', label: 'McDo Katipunan', clearHref: '?status=active' },
    ]
    const r = buildResultSummary({ sectionTotals: [1860], activeFilters: filters })
    expect(r.total).toBe(1860)
    expect(r.chips).toHaveLength(2)
    expect(r.chips[0]).toMatchObject({ key: 'status', label: 'Active' })
    expect(r.hasActiveFilters).toBe(true)
  })

  it('treats an empty/whitespace filter label as not-present', () => {
    const r = buildResultSummary({
      sectionTotals: [0],
      activeFilters: [{ key: 'q', label: '   ', clearHref: '?' }],
    })
    expect(r.chips).toHaveLength(0)
    expect(r.hasActiveFilters).toBe(false)
  })
})
