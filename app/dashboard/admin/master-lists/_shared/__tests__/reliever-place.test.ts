import { describe, it, expect } from 'vitest'
import { relieverPlace } from '../reliever-place'

const branches = [{ id: 'first' }, { id: 'other' }]
const guard = { name: 'Juan Cruz' }

describe('relieverPlace', () => {
  it('lets only the first store of the bucket move a guard into place 5 (elsewhere no cell would show him)', () => {
    expect(relieverPlace('first', branches, undefined).canMoveToReliever).toBe(true)
    expect(relieverPlace('other', branches, undefined).canMoveToReliever).toBe(false)
  })

  it('reports a guard held in place 5 by a later store, so he is not invisible', () => {
    expect(relieverPlace('other', branches, guard).savedHere).toBe(guard)
  })

  it('reports nothing for an empty place 5, or for the first store (its place 5 is the reliever cell)', () => {
    expect(relieverPlace('other', branches, undefined).savedHere).toBeNull()
    expect(relieverPlace('first', branches, guard).savedHere).toBeNull()
  })
})
