import { describe, it, expect } from 'vitest'
import { canEditGroups } from '../can-edit'

const base = { isAdmin: false, isSa: false, canEditMasterLists: false, saClientIds: [] as string[], clientId: 'ps' }

describe('canEditGroups — the UI mirror of can_edit_store_groups + the master-lists app gate', () => {
  it('admin with master-lists edit → yes; restricted admin → no', () => {
    expect(canEditGroups({ ...base, isAdmin: true, canEditMasterLists: true })).toBe(true)
    expect(canEditGroups({ ...base, isAdmin: true, canEditMasterLists: false })).toBe(false)
  })
  it('an admin who is ALSO an SA of the client but restricted on master-lists sees nothing (the action would refuse)', () => {
    expect(canEditGroups({ ...base, isAdmin: true, isSa: true, canEditMasterLists: false, saClientIds: ['ps'] })).toBe(false)
  })
  it('SA of this client → yes; SA of another client → no', () => {
    expect(canEditGroups({ ...base, isSa: true, saClientIds: ['ps'] })).toBe(true)
    expect(canEditGroups({ ...base, isSa: true, saClientIds: ['mc'] })).toBe(false)
  })
  it('supervisor (neither admin nor SA) → never', () => {
    expect(canEditGroups({ ...base, saClientIds: ['ps'] })).toBe(false)
  })
  it('no client → never', () => {
    expect(canEditGroups({ ...base, isAdmin: true, canEditMasterLists: true, clientId: null })).toBe(false)
  })
})
