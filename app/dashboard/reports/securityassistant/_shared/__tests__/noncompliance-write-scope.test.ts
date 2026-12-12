import { describe, it, expect, vi, beforeEach } from 'vitest'
import { loadWritableDetachmentIds } from '../noncompliance-write-scope'

const rpc = vi.fn()
const supabase = { rpc: (...a: unknown[]) => rpc(...a) } as never

beforeEach(() => {
  rpc.mockReset()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('loadWritableDetachmentIds', () => {
  it.each([[['admin']], [['super_admin']], [['department_manager']]])('returns null (everywhere) for the admin tier %j, no RPC', async (roles) => {
    expect(await loadWritableDetachmentIds(supabase, roles)).toBeNull()
    expect(rpc).not.toHaveBeenCalled()
  })

  it('returns the session scope for everyone else', async () => {
    rpc.mockResolvedValue({ data: ['d1', 'd2'], error: null })
    expect(await loadWritableDetachmentIds(supabase, ['sa', 'supervisor'])).toEqual(['d1', 'd2'])
    expect(rpc).toHaveBeenCalledWith('viewer_scope_detachment_ids')
  })

  it('fails closed ([]) on an RPC error, a thrown call and a malformed answer', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { code: '42501', message: 'nope' } })
    expect(await loadWritableDetachmentIds(supabase, ['supervisor'])).toEqual([])
    rpc.mockRejectedValueOnce(new Error('network'))
    expect(await loadWritableDetachmentIds(supabase, ['supervisor'])).toEqual([])
    rpc.mockResolvedValueOnce({ data: null, error: null })
    expect(await loadWritableDetachmentIds(supabase, ['supervisor'])).toEqual([])
  })
})
