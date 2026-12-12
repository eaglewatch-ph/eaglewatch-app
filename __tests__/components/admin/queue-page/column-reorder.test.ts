import { describe, it, expect } from 'vitest'
import { applyColumnOrder, reorderArray } from '@/components/admin/queue-page/column-reorder'

describe('applyColumnOrder', () => {
  it('returns original order when order array is empty', () => {
    const cols = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
    expect(applyColumnOrder(cols, [])).toEqual(cols)
  })

  it('sorts columns to match the given order', () => {
    const cols = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
    expect(applyColumnOrder(cols, ['c', 'a', 'b'])).toEqual([{ id: 'c' }, { id: 'a' }, { id: 'b' }])
  })

  it('puts columns not in order array at the end', () => {
    const cols = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
    expect(applyColumnOrder(cols, ['c', 'b'])).toEqual([{ id: 'c' }, { id: 'b' }, { id: 'a' }])
  })

  it('does not mutate the input array', () => {
    const cols = [{ id: 'a' }, { id: 'b' }]
    const copy = [...cols]
    applyColumnOrder(cols, ['b', 'a'])
    expect(cols).toEqual(copy)
  })
})

describe('reorderArray', () => {
  it('moves an item from one index to another', () => {
    expect(reorderArray(['a', 'b', 'c', 'd'], 0, 2)).toEqual(['b', 'c', 'a', 'd'])
  })

  it('is a no-op when fromIndex equals toIndex', () => {
    expect(reorderArray(['a', 'b', 'c'], 1, 1)).toEqual(['a', 'b', 'c'])
  })

  it('handles moving last item to first', () => {
    expect(reorderArray(['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'b'])
  })

  it('does not mutate the input array', () => {
    const arr = ['a', 'b', 'c']
    reorderArray(arr, 0, 2)
    expect(arr).toEqual(['a', 'b', 'c'])
  })
})
