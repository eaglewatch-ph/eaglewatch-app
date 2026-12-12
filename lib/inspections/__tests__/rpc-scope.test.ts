import { describe, expect, it } from 'vitest'
import { scopeToRpcArgs } from '../rpc-scope'

describe('scopeToRpcArgs', () => {
  it('no scope: every argument is null (not narrowed)', () => {
    expect(scopeToRpcArgs()).toEqual({ p_submitted_by: null, p_sa_id: null, p_store_id: null, p_from: null, p_to: null })
  })

  it("maps the page's viewer scope onto the rpc arguments (from/to bound the visit instant)", () => {
    expect(scopeToRpcArgs({ submittedBy: 'u1', saId: 'sa1', storeId: 'store-3', from: '2026-10-01T00:00:00.000Z', to: '2026-10-02T00:00:00.000Z' })).toEqual({
      p_submitted_by: 'u1', p_sa_id: 'sa1', p_store_id: 'store-3', p_from: '2026-10-01T00:00:00.000Z', p_to: '2026-10-02T00:00:00.000Z',
    })
  })

  it('treats null from/to and an empty scope as not narrowed', () => {
    expect(scopeToRpcArgs({ from: null, to: null })).toMatchObject({ p_from: null, p_to: null, p_submitted_by: null })
  })
})
