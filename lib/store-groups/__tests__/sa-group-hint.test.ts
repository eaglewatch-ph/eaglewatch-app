import { describe, it, expect } from 'vitest'
import { buildSnapshot } from '../snapshot'
import { saOtherGroups } from '../sa-group-hint'

const SA = 'sa-1'
const b = (id: string, store_group: number | null, sa_key = SA, status = 'operational') =>
  ({ id, store_group, status, sa_key, sa_name_raw: null })
const snap = (...branches: ReturnType<typeof b>[]) => buildSnapshot({ branches, names: [] })

describe('saOtherGroups (the Supervisors-tab hint)', () => {
  it('a store with no group whose SA keeps the other stores in one group names that group', () => {
    expect(saOtherGroups(snap(b('x', null), b('a', 19), b('c', 19)), 'x')).toEqual([19])
  })
  it('names every group when the SA spans several (sorted, once each)', () => {
    expect(saOtherGroups(snap(b('x', 30), b('a', 21), b('c', 19), b('d', 21)), 'x')).toEqual([19, 21])
  })
  it('says nothing once the store shares a group with another store of its SA (a wrong hint would send admins to re-move it)', () => {
    expect(saOtherGroups(snap(b('x', 19), b('a', 19), b('c', 20)), 'x')).toBeNull()
  })
  it('ignores other SAs\' stores, inactive stores and ungrouped stores', () => {
    expect(saOtherGroups(snap(b('x', null), b('a', 5, 'sa-2'), b('c', 6, SA, 'terminated'), b('d', null)), 'x')).toBeNull()
  })
  it('says nothing for an inactive store or a store whose SA is a raw name / unassigned', () => {
    expect(saOtherGroups(snap(b('x', null, SA, 'terminated'), b('a', 19)), 'x')).toBeNull()
    expect(saOtherGroups(snap(b('x', null, 'raw:dee lim'), b('a', 19, 'raw:dee lim')), 'x')).toBeNull()
    expect(saOtherGroups(snap(b('x', null, 'unassigned'), b('a', 19, 'unassigned')), 'x')).toBeNull()
  })
})
