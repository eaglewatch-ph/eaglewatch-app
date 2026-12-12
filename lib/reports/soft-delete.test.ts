import { describe, it, expect } from 'vitest'
import { softDeletePatch, restorePatch, PURGE_CHUNK, chunk } from './soft-delete'

describe('softDeletePatch', () => {
  it('sets deleted_at + deleted_by', () => {
    expect(softDeletePatch('actor-1', '2026-06-22T00:00:00.000Z')).toEqual({
      deleted_at: '2026-06-22T00:00:00.000Z',
      deleted_by: 'actor-1',
    })
  })
})

describe('restorePatch', () => {
  it('clears deleted_at + deleted_by', () => {
    expect(restorePatch()).toEqual({ deleted_at: null, deleted_by: null })
  })
})

describe('PURGE_CHUNK', () => {
  it('is 50 (URL-safe .in() chunk size)', () => expect(PURGE_CHUNK).toBe(50))
})

describe('chunk', () => {
  it('splits into fixed-size groups', () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]])
  })
  it('returns [] for empty input', () => {
    expect(chunk([], 2)).toEqual([])
  })
})
