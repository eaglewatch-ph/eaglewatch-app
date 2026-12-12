import { describe, it, expect } from 'vitest'
import { regularGuardGapRows, type PooledRequirement } from '../regular-guard-gaps'

const pool = (over: Partial<PooledRequirement> = {}): PooledRequirement => ({
  name: 'Cybergate', clientName: 'Accenture', required: 20, onDuty: 14, subCount: 0, ...over,
})

describe('regularGuardGapRows', () => {
  it('a short pool → one row with the right gap, labelled with its subs', () => {
    expect(regularGuardGapRows(new Map([['m', pool({ subCount: 1 })]]))).toEqual([
      { id: 'm', name: 'Cybergate (+1 sub)', clientName: 'Accenture', required: 20, gap: 6 },
    ])
  })

  it('a covered pool (on duty ≥ required) → no row', () => {
    expect(regularGuardGapRows(new Map([['a', pool({ onDuty: 20 })], ['b', pool({ onDuty: 25 })]]))).toEqual([])
  })

  it('a sub never appears as its own row: only the pool’s main key is read', () => {
    // loadPooledCoverageAll keys by the main; the sub id is absent from the map
    const rows = regularGuardGapRows(new Map([['m', pool({ subCount: 2 })]]))
    expect(rows.map((r) => r.id)).toEqual(['m'])
  })

  it('sorts by gap descending (ties by name)', () => {
    const rows = regularGuardGapRows(new Map([
      ['a', pool({ name: 'B', required: 10, onDuty: 8 })],
      ['b', pool({ name: 'A', required: 30, onDuty: 10 })],
      ['c', pool({ name: 'A2', required: 10, onDuty: 8 })],
    ]))
    expect(rows.map((r) => [r.id, r.gap])).toEqual([['b', 20], ['c', 2], ['a', 2]])
  })

  it('keeps a null client name for the action to label', () => {
    expect(regularGuardGapRows(new Map([['m', pool({ clientName: null })]]))[0].clientName).toBeNull()
  })
})
