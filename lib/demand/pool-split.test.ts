import { describe, it, expect } from 'vitest'
import { buildPoolSplit, formatPoolSplit } from './pool-split'

const p = (id: string, name: string, ds: number, ns: number) => ({ id, name, ds, ns })

describe('buildPoolSplit', () => {
  it('returns the parts when they sum to the total shown on the row', () => {
    const parts = [p('m', 'A', 8, 8), p('s', 'A ADHOC', 8, 8)]
    expect(buildPoolSplit(parts, 16, 16)).toEqual(parts)
  })
  it('keeps a part with 0 DS and 0 NS', () => {
    expect(buildPoolSplit([p('m', 'A', 8, 8), p('s', 'B', 0, 0)], 8, 8)).toHaveLength(2)
  })
  it('returns null when DS or NS does not sum to the total (never a wrong split)', () => {
    expect(buildPoolSplit([p('m', 'A', 8, 8), p('s', 'B', 8, 8)], 17, 16)).toBeNull()
    expect(buildPoolSplit([p('m', 'A', 8, 8), p('s', 'B', 8, 8)], 16, 15)).toBeNull()
  })
  it('returns null for fewer than two parts', () => {
    expect(buildPoolSplit([p('m', 'A', 8, 8)], 8, 8)).toBeNull()
    expect(buildPoolSplit([], 0, 0)).toBeNull()
  })
})

describe('formatPoolSplit', () => {
  it('reads "Name DS/NS + Name DS/NS"', () => {
    expect(formatPoolSplit([p('m', 'Cyber Park', 8, 8), p('s', 'Cyber Park ADHOC', 8, 8)]))
      .toBe('Cyber Park 8/8 + Cyber Park ADHOC 8/8')
  })
})
