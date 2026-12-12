import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// 3b-1 B10: apply_awol_unverified refuses (P0001 'apply_awol_unverified: the store has closed', nothing written) a flip for a guard whose
// store has closed. The sweep counts that apart from real errors and goes on with the next guard.

const m = vi.hoisted(() => ({ rpcReplies: new Map<string, { data: unknown; error: unknown }>() }))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      const q: Record<string, unknown> = {
        select: () => q,
        in: async () => ({
          data: table === 'v_overdue_movements' ? null : [
            { id: 'g1', status: 'on_sick_leave', detachment_id: 'd1', user_id: null, email: null, full_name: 'A', guard_code: 'A1' },
            { id: 'g2', status: 'on_sick_leave', detachment_id: 'd2', user_id: null, email: null, full_name: 'B', guard_code: 'B2' },
          ],
          error: null,
        }),
        then: (res: (v: unknown) => unknown) => Promise.resolve({
          data: [
            { id: 'm1', guard_id: 'g1', movement_type: 'on_sick_leave', created_at: '2026-06-01', effective_date: '2026-05-25', expected_return: '2026-06-01', detachment_id: 'd1' },
            { id: 'm2', guard_id: 'g2', movement_type: 'on_sick_leave', created_at: '2026-06-01', effective_date: '2026-05-25', expected_return: '2026-06-01', detachment_id: 'd2' },
          ],
          error: null,
        }).then(res),
      }
      return q
    },
    rpc: async (_name: string, args: { p_guard_id: string }) => m.rpcReplies.get(args.p_guard_id) ?? { data: 'new-id', error: null },
  }),
}))
vi.mock('./awol-notify', () => ({ notifyAwolFlip: vi.fn(async () => ({ guardChannel: 'app' })) }))

import { runAwolUnverifiedSweep } from './awol-sweep'

beforeEach(() => {
  m.rpcReplies.clear()
  process.env.AWOL_UNVERIFIED_SWEEP_ENABLED = 'true'
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { delete process.env.AWOL_UNVERIFIED_SWEEP_ENABLED; vi.restoreAllMocks() })

describe('runAwolUnverifiedSweep, closed store', () => {
  it('a closed-store refusal is skipped (not an error); the next guard is still flipped', async () => {
    m.rpcReplies.set('g1', { data: null, error: { code: 'P0001', message: 'apply_awol_unverified: the store has closed' } })
    const out = await runAwolUnverifiedSweep()
    expect(out).toMatchObject({ flipped: 1, errors: 0, skippedClosedStore: 1 })
    expect(console.error).not.toHaveBeenCalled()
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).toContain('g1')
  })

  it('any other RPC error is still an error', async () => {
    m.rpcReplies.set('g1', { data: null, error: { code: 'P0001', message: 'some other raise' } })
    m.rpcReplies.set('g2', { data: null, error: { code: 'XX000', message: 'boom' } })
    expect(await runAwolUnverifiedSweep()).toMatchObject({ flipped: 0, errors: 2, skippedClosedStore: 0 })
  })
})
