import { describe, it, expect } from 'vitest'
import { partitionEligible, groupByTarget } from '../reassign-plan'

describe('partitionEligible', () => {
  it('keeps only ids in the eligible set, in submitted order, de-duplicated', () => {
    const { eligible, dropped } = partitionEligible(
      ['a', 'b', 'a', 'c'],
      new Set(['a', 'c']),
    )
    expect(eligible).toEqual(['a', 'c'])
    expect(dropped).toEqual(['b'])
  })

  it('drops everything when nothing is eligible', () => {
    const { eligible, dropped } = partitionEligible(['x', 'y'], new Set())
    expect(eligible).toEqual([])
    expect(dropped).toEqual(['x', 'y'])
  })

  it('handles an empty submission', () => {
    const { eligible, dropped } = partitionEligible([], new Set(['a']))
    expect(eligible).toEqual([])
    expect(dropped).toEqual([])
  })
})

describe('groupByTarget', () => {
  it('groups guard ids by their reassign target store', () => {
    const targets = new Map<string, string>([
      ['g1', 'retiro'],
      ['g2', 'malabon'],
      ['g3', 'retiro'],
    ])
    const { groups, unresolved } = groupByTarget(['g1', 'g2', 'g3'], targets)
    expect(groups.get('retiro')).toEqual(['g1', 'g3'])
    expect(groups.get('malabon')).toEqual(['g2'])
    expect(unresolved).toEqual([])
  })

  it('collects ids with no known target into unresolved', () => {
    const targets = new Map<string, string | null>([
      ['g1', 'retiro'],
      ['g2', null],
    ])
    const { groups, unresolved } = groupByTarget(['g1', 'g2', 'g3'], targets)
    expect(groups.get('retiro')).toEqual(['g1'])
    expect(unresolved).toEqual(['g2', 'g3'])
  })

  it('preserves first-seen target order', () => {
    const targets = new Map<string, string>([
      ['g1', 'b'],
      ['g2', 'a'],
    ])
    const { groups } = groupByTarget(['g1', 'g2'], targets)
    expect([...groups.keys()]).toEqual(['b', 'a'])
  })
})
