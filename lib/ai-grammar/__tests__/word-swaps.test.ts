// lib/ai-grammar/__tests__/word-swaps.test.ts
import { describe, it, expect } from 'vitest'
import { topWordSwaps } from '../word-swaps'

describe('topWordSwaps', () => {
  it('extracts adjacent removed->added word runs, lower-cased and trimmed', () => {
    const pairs = [
      { original: 'nakita ni guard', suggested: 'seen by guard' },
      { original: 'nakita niya', suggested: 'seen by them' },
    ]
    const swaps = topWordSwaps(pairs, { minCount: 1 })
    expect(swaps).toContainEqual(expect.objectContaining({ from: 'nakita', to: 'seen' }))
  })
  it('ignores case-only and punctuation-only edits (not a word swap)', () => {
    const pairs = [
      { original: 'Nakita ko siya.', suggested: 'nakita ko siya' },
      { original: 'guard sleeping, na', suggested: 'guard sleeping. na' },
    ]
    expect(topWordSwaps(pairs, { minCount: 1 })).toEqual([])
  })
  it('compares words without their surrounding punctuation', () => {
    const pairs = [{ original: 'guard nakita.', suggested: 'guard saw.' }, { original: '"nakita"', suggested: '"saw"' }]
    expect(topWordSwaps(pairs)).toEqual([{ from: 'nakita', to: 'saw', count: 2 }])
  })
  it('only shows a swap seen at least `minCount` times (default 2)', () => {
    const once = [{ original: 'nakita ang', suggested: 'saw the' }]
    expect(topWordSwaps(once)).toEqual([])
    const twice = [...once, { original: 'nakita rin', suggested: 'saw also' }]
    expect(topWordSwaps(twice).some((s) => s.from === 'nakita' && s.to === 'saw')).toBe(true)
  })
  it('caps at the top N (default 10), sorted by count descending', () => {
    const pairs = Array.from({ length: 15 }, (_, i) => ({ original: `word${i} common`, suggested: `changed${i} common` }))
      .concat([{ original: 'common frequent', suggested: 'common frequent2' }, { original: 'x frequent', suggested: 'x frequent2' }])
    const swaps = topWordSwaps(pairs, { minCount: 1, top: 10 })
    expect(swaps.length).toBeLessThanOrEqual(10)
    expect(swaps[0].count).toBeGreaterThanOrEqual(swaps[swaps.length - 1].count)
  })
  it('no removed/added adjacency ⇒ no swap recorded', () => {
    expect(topWordSwaps([{ original: 'same text', suggested: 'same text' }], { minCount: 1 })).toEqual([])
  })
})
