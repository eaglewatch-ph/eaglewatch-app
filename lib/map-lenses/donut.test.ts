// lib/map-lenses/donut.test.ts
import { describe, it, expect } from 'vitest'
import { sumComposition, dominantSegment, segmentsToArcs } from './donut'
import type { DonutSegment } from './types'

const seg = (key: string, color: string, count: number): DonutSegment => ({ key, color, count })

describe('sumComposition', () => {
  it('sums child compositions by key, preserving first-seen colour + order', () => {
    const children = [
      [seg('deployed', '#16a34a', 3), seg('rtb', '#dc2626', 1)],
      [seg('deployed', '#16a34a', 2), seg('tempOut', '#f59e0b', 4)],
    ]
    expect(sumComposition(children)).toEqual([
      seg('deployed', '#16a34a', 5),
      seg('rtb', '#dc2626', 1),
      seg('tempOut', '#f59e0b', 4),
    ])
  })
  it('returns [] for no children', () => {
    expect(sumComposition([])).toEqual([])
  })
})

describe('dominantSegment', () => {
  it('returns the highest-count segment', () => {
    expect(dominantSegment([seg('a', '#1', 2), seg('b', '#2', 5), seg('c', '#3', 1)])?.key).toBe('b')
  })
  it('returns null for empty composition', () => {
    expect(dominantSegment([])).toBeNull()
  })
})

describe('segmentsToArcs', () => {
  it('produces stroke-dash arcs summing to the circumference, zero-counts dropped', () => {
    const C = 100
    const arcs = segmentsToArcs([seg('a', '#1', 1), seg('b', '#2', 3), seg('c', '#3', 0)], C)
    expect(arcs.map((a) => a.key)).toEqual(['a', 'b'])
    expect(arcs[0]).toMatchObject({ color: '#1', len: 25, offset: -0 })
    expect(arcs[1]).toMatchObject({ color: '#2', len: 75, offset: -25 })
  })
  it('returns [] when total is zero', () => {
    expect(segmentsToArcs([seg('a', '#1', 0)], 100)).toEqual([])
  })
})
