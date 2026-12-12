import { describe, it, expect } from 'vitest'
import { buildSnapshot, emptySnapshot } from '../snapshot'

const raw = {
  branches: [
    { id: 'b', store_group: 1, status: 'operational', sa_key: 'e1', sa_name_raw: null },
    { id: 'a', store_group: 1, status: 'single_post', sa_key: 'e1', sa_name_raw: null },
    { id: 'c', store_group: 1, status: 'terminated', sa_key: 'e1', sa_name_raw: null },
    { id: 'd', store_group: 2, status: 'operational', sa_key: 'raw:dee lim', sa_name_raw: '  Dee Lim ' },
    { id: 'e', store_group: null, status: 'operational', sa_key: 'unassigned', sa_name_raw: null },
  ],
  names: [{ store_group: 1, name: 'Iloilo' }],
  relievers: [{ store_group: 1, detachment_id: 'b' }],
}

describe('buildSnapshot', () => {
  it('members are ACTIVE only and sorted (matches SQL store_group_members)', () => {
    const s = buildSnapshot(raw)
    expect(s.membersByGroup.get(1)).toEqual(['a', 'b'])
    expect(s.membersByGroup.get(2)).toEqual(['d'])
    expect(s.membersByGroup.has(0)).toBe(false)
  })
  it('indexes group, status, SA key, names and a raw label per raw key', () => {
    const s = buildSnapshot(raw)
    expect(s.groupById.get('c')).toBe(1)
    expect(s.groupById.get('e')).toBeNull()
    expect(s.statusById.get('c')).toBe('terminated')
    expect(s.saKeyById.get('d')).toBe('raw:dee lim')
    expect(s.nameByGroup.get(1)).toBe('Iloilo')
    expect(s.rawLabelBySaKey.get('raw:dee lim')).toBe('Dee Lim')
    expect(s.relieverByGroup.get(1)).toBe('b')
    expect(s.nameById.get('a')).toBe('a')   // name defaults to the id when the RPC row lacks one
  })
  it('empty snapshot is usable', () => {
    expect(emptySnapshot().membersByGroup.size).toBe(0)
  })
})
