import { describe, it, expect } from 'vitest'
import { isDeadlock, toGroupActionError, parseGroupResult, parseRelieverResult } from '../errors'

describe('store-group action errors', () => {
  it('recognises a deadlock', () => {
    expect(isDeadlock({ code: '40P01' })).toBe(true)
    expect(isDeadlock({ code: '42501' })).toBe(false)
    expect(isDeadlock(null)).toBe(false)
  })
  it('maps DB refusals to short user messages; never leaks raw errors', () => {
    expect(toGroupActionError({ code: '42501', message: 'Not authorized to edit store groups' })).toBe("You can't edit groups for this client.")
    expect(toGroupActionError({ code: 'SG409', message: 'x' })).toBe('This group changed — refresh the page and try again.')
    expect(toGroupActionError({ code: 'SG422', message: 'That group belongs to another SA' })).toBe('That group belongs to another SA')
    expect(toGroupActionError({ code: 'SG404', message: 'Branch not found' })).toBe('Branch not found')
    expect(toGroupActionError({ code: '40P01', message: 'deadlock detected' })).toBe('Another change was saving at the same moment — try again.')
    expect(toGroupActionError({ code: 'XX000', message: 'internal stack…' })).toBe("Couldn't save the group change. Try again.")
    expect(toGroupActionError({ code: undefined, message: 'TypeError: fetch failed' })).toBe("Couldn't save the group change. Try again.")
  })
  it('parses the RPC result, including the before label', () => {
    expect(parseGroupResult({ store_group: 4, name: 'Iloilo', prev_store_group: 7, prev_name: null }))
      .toEqual({ storeGroup: 4, name: 'Iloilo', prevStoreGroup: 7, prevName: null })
    expect(parseGroupResult(null)).toEqual({ storeGroup: null, name: null, prevStoreGroup: null, prevName: null })
  })
  it('parses the reliever result', () => {
    expect(parseRelieverResult({ store_group: 4, reliever_id: 'b', prev_reliever_id: null }))
      .toEqual({ storeGroup: 4, relieverId: 'b', prevRelieverId: null })
  })
})
