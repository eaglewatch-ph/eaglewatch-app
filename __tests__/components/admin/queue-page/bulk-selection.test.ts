// __tests__/components/admin/queue-page/bulk-selection.test.ts
import { describe, it, expect } from 'vitest'
import {
  effectiveSelectionCount,
  buildBulkSelection,
  bulkSelectionIds,
  pluralize,
} from '@/components/admin/queue-page/bulk-selection'

describe('effectiveSelectionCount', () => {
  it('ids-mode → number of selected ids', () => {
    expect(effectiveSelectionCount({ mode: 'ids', ids: ['a', 'b', 'c'], totalMatching: 0, excludedIds: [] })).toBe(3)
  })
  it('filter-mode → total matching minus excluded', () => {
    expect(effectiveSelectionCount({ mode: 'filter', ids: [], totalMatching: 1860, excludedIds: ['x', 'y'] })).toBe(1858)
  })
  it('filter-mode never goes negative', () => {
    expect(effectiveSelectionCount({ mode: 'filter', ids: [], totalMatching: 2, excludedIds: ['a', 'b', 'c'] })).toBe(0)
  })
})

describe('buildBulkSelection', () => {
  it('ids-mode → {mode:ids, ids}', () => {
    expect(buildBulkSelection({ mode: 'ids', ids: ['a', 'b'], filter: { status: 'active' }, excludedIds: ['z'] }))
      .toEqual({ mode: 'ids', ids: ['a', 'b'] })
  })
  it('filter-mode → {mode:filter, filter, excludedIds} (never carries an id array)', () => {
    expect(buildBulkSelection({ mode: 'filter', ids: ['ignored'], filter: { status: 'active', area: 'NCR' }, excludedIds: ['z'] }))
      .toEqual({ mode: 'filter', filter: { status: 'active', area: 'NCR' }, excludedIds: ['z'] })
  })
})

describe('bulkSelectionIds', () => {
  it('returns ids in ids-mode', () => {
    expect(bulkSelectionIds({ mode: 'ids', ids: ['a'] })).toEqual(['a'])
  })
  it('returns null in filter-mode (no id array exists)', () => {
    expect(bulkSelectionIds({ mode: 'filter', filter: {}, excludedIds: [] })).toBeNull()
  })
})

describe('pluralize', () => {
  it('singular for n === 1', () => {
    expect(pluralize('guard', 1)).toBe('1 guard')
  })
  it('plural otherwise', () => {
    expect(pluralize('guard', 0)).toBe('0 guards')
    expect(pluralize('detachment', 3)).toBe('3 detachments')
  })
})
