import { describe, expect, it, vi } from 'vitest'
import { makeFakeAdmin, rpcCalls } from './fake-admin'
import { invalidateMcdoSendsForDetachments, loadHeldCountsByDetachment, loadRovingPickCounts } from '../mcdo-sends'

describe('invalidateMcdoSendsForDetachments', () => {
  it('calls the RPC once per distinct detachment, in a stable order, skipping empties', async () => {
    const a = makeFakeAdmin()
    await invalidateMcdoSendsForDetachments(a, ['d-2', null, 'd-1', 'd-2', undefined], 'store_edited')
    expect(rpcCalls(a).map((c) => c.args)).toEqual([
      { p_uir_ids: null, p_detachment_id: 'd-1', p_our_type: null, p_reason: 'store_edited' },
      { p_uir_ids: null, p_detachment_id: 'd-2', p_our_type: null, p_reason: 'store_edited' },
    ])
  })

  it('keeps going after one detachment fails', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const a = makeFakeAdmin({ rpc: (_f, args) => args.p_detachment_id === 'd-1' ? new Error('x') : { data: 1, error: null } })
    await invalidateMcdoSendsForDetachments(a, ['d-1', 'd-2'], 'r')
    expect(rpcCalls(a)).toHaveLength(2)
    spy.mockRestore()
  })
})

describe('loadHeldCountsByDetachment', () => {
  it('reads the grouped counts from the RPC, not the held rows (#2038)', async () => {
    const a = makeFakeAdmin({ rpc: () => ({ data: { 'd-1': 2, 'd-2': '1' }, error: null }) })
    expect(await loadHeldCountsByDetachment(a)).toEqual({ ok: true, counts: { 'd-1': 2, 'd-2': 1 } })
    expect(rpcCalls(a).map((c) => c.fn)).toEqual(['mcdo_held_counts_by_detachment'])
    expect(a.calls.filter((c) => c.op !== 'rpc')).toEqual([])
  })

  it('a failed read is { error: true }, never a thrown error', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(await loadHeldCountsByDetachment(makeFakeAdmin({ rpc: () => ({ data: null, error: { message: 'down' } }) }))).toEqual({ error: true })
    expect(await loadHeldCountsByDetachment(makeFakeAdmin({ rpc: () => new Error('x') }))).toEqual({ error: true })
    spy.mockRestore()
  })
})

describe('loadRovingPickCounts', () => {
  it('reads the roving held counts from its own RPC, never the existing held counts one (the deployed app reads that shape)', async () => {
    const a = makeFakeAdmin({ rpc: () => ({ data: { 'd-1': 3, 'd-2': '1' }, error: null }) })
    expect(await loadRovingPickCounts(a)).toEqual({ ok: true, counts: { 'd-1': 3, 'd-2': 1 } })
    expect(rpcCalls(a).map((c) => c.fn)).toEqual(['mcdo_roving_pick_counts_by_detachment'])
  })

  it('a failed read is { error: true } so the screen hides the counts instead of showing 0 held', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(await loadRovingPickCounts(makeFakeAdmin({ rpc: () => ({ data: null, error: { message: 'down' } }) }))).toEqual({ error: true })
    expect(await loadRovingPickCounts(makeFakeAdmin({ rpc: () => new Error('x') }))).toEqual({ error: true })
    spy.mockRestore()
  })
})
