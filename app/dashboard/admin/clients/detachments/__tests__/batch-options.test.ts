import { describe, it, expect } from 'vitest'
import { batchIdToFetch, withCurrentBatch } from '../batch-options'

const active = [
  { id: 'b1', batch_number: 1, active: true },
  { id: 'b2', batch_number: 2, active: true },
]

// Failure caught (#2420): a store on a deactivated batch showed "Choose a batch…" and every save was blocked.
describe('batch options for the store edit form', () => {
  it('adds the current batch once, flagged inactive, when it is not in the active list', () => {
    const current = { id: 'b7', batch_number: 7, active: false }
    const out = withCurrentBatch(active, 'b7', current)
    expect(out.filter((b) => b.id === 'b7')).toEqual([{ id: 'b7', batch_number: 7, active: false }])
    expect(out).toHaveLength(3)
  })

  it('keeps the stored batch id selectable when its lookup found no row (failed read)', () => {
    const out = withCurrentBatch(active, 'b7', null)
    expect(out.find((b) => b.id === 'b7')).toEqual({ id: 'b7', batch_number: null })
    expect(out).toHaveLength(3)
  })

  it('does not duplicate a current batch that is already active', () => {
    const out = withCurrentBatch(active, 'b2', { id: 'b2', batch_number: 2, active: true })
    expect(out.filter((b) => b.id === 'b2')).toHaveLength(1)
    expect(out).toHaveLength(2)
  })

  it('adds nothing for a store with no batch', () => {
    expect(withCurrentBatch(active, null, null)).toEqual(active)
  })

  it('only asks for the current batch row when it is set and not in the active list', () => {
    expect(batchIdToFetch(active, 'b7')).toBe('b7')
    expect(batchIdToFetch(active, 'b1')).toBeNull()
    expect(batchIdToFetch(active, null)).toBeNull()
  })
})
