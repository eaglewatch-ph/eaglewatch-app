import { describe, it, expect } from 'vitest'
import { groupMembersFrom } from '../load'

describe('groupMembersFrom — reliever sibling sets from ONE detachments read', () => {
  it('keys by client:group, only for the involved clients, skipping ungrouped rows', () => {
    const m = groupMembersFrom([
      { id: 'a', client_id: 'ps', store_group: 1 }, { id: 'b', client_id: 'ps', store_group: 1 },
      { id: 'c', client_id: 'ps', store_group: null }, { id: 'd', client_id: 'mc', store_group: 1 },
      { id: 'e', client_id: null, store_group: 1 },
    ], new Set(['ps']))
    expect([...m.entries()]).toEqual([['ps:1', ['a', 'b']]])
  })
  it('groups by the STORED number as given: gaps are kept, nothing is renumbered', () => {
    const m = groupMembersFrom([
      { id: 'a', client_id: 'ps', store_group: 7 }, { id: 'b', client_id: 'ps', store_group: 22 },
      { id: 'c', client_id: 'ps', store_group: 7 },
    ], new Set(['ps']))
    expect([...m.entries()]).toEqual([['ps:7', ['a', 'c']], ['ps:22', ['b']]])
  })
})
