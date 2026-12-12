import { describe, it, expect } from 'vitest'
import { captureFilters, hasFilterParams, isExcluded } from '@/lib/queue-views/filter-params'

describe('filter-params', () => {
  it('treats pagination, row, and view as excluded (non-filter)', () => {
    expect(isExcluded('per_page')).toBe(true)
    expect(isExcluded('row')).toBe(true)
    expect(isExcluded('view')).toBe(true)
    expect(isExcluded('operational_page')).toBe(true)
    expect(isExcluded('q')).toBe(false)
  })
  it('captureFilters keeps only filter params, sorted, and drops view=none', () => {
    const sp = new URLSearchParams('q=eton&per_page=50&view=none&area=NCR&operational_page=2')
    expect(captureFilters(sp)).toBe('area=NCR&q=eton')
  })
  it('hasFilterParams is false when only pagination/view present', () => {
    expect(hasFilterParams(new URLSearchParams('per_page=50&operational_page=2&view=none'))).toBe(false)
    expect(hasFilterParams(new URLSearchParams(''))).toBe(false)
  })
  it('hasFilterParams is true when a real filter is present', () => {
    expect(hasFilterParams(new URLSearchParams('q=eton&per_page=50'))).toBe(true)
  })
})
