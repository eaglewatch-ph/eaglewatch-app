import { describe, it, expect } from 'vitest'
import { dtrGroupLabel } from '../dtr-label'
import { buildSnapshot } from '../snapshot'

const snapshot = buildSnapshot({
  branches: [
    { id: 'grouped', store_group: 3, status: 'operational', sa_key: 'unassigned', sa_name_raw: null },
    { id: 'ungrouped', store_group: null, status: 'operational', sa_key: 'unassigned', sa_name_raw: null },
  ],
  names: [{ store_group: 3, name: 'Iloilo' }],
})

describe('dtrGroupLabel — the DTR group chip text', () => {
  it('the snapshot knows a grouped branch: its number and name win over the raw column', () => {
    expect(dtrGroupLabel('grouped', 9, snapshot)).toBe('Group 3 · Iloilo')
  })
  it('the snapshot says explicitly null (ungrouped): no chip, even if the raw column still holds a number', () => {
    expect(dtrGroupLabel('ungrouped', 9, snapshot)).toBeNull()
  })
  it('the snapshot is missing (failed load, or it does not list the branch): the raw column backs it, number only', () => {
    expect(dtrGroupLabel('grouped', 9, null)).toBe('Group 9')
    expect(dtrGroupLabel('not-in-snapshot', 9, snapshot)).toBe('Group 9')
  })
  it('the raw column is null and there is no snapshot answer: no chip', () => {
    expect(dtrGroupLabel('x', null, null)).toBeNull()
    expect(dtrGroupLabel('not-in-snapshot', null, snapshot)).toBeNull()
  })
})
