import { describe, it, expect, vi, beforeEach } from 'vitest'

// R1-F1: the guard Deviations loader read get_consecutive_streaks through the SERVICE key for every viewer, so a supervisor / SA saw the
// dated guard-days (and detachment names) of other sites. Below the admin tier the loader must call the RPC on the viewer's own session
// (the RPC is row-scoped to the caller there); the admin tier keeps the unscoped service read.

const adminRpc = vi.fn()
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: adminRpc }) }))

import { loadDeviationsForGuard } from '../load-for-guard'

const sessionRpc = vi.fn()
function stub() {
  return {
    rpc: sessionRpc,
    from: () => {
      const result = { data: [], error: null }
      const chain: any = new Proxy({}, { get: (_, prop) => (prop === 'then' ? (res: (v: unknown) => unknown) => res(result) : () => chain) })
      return chain
    },
  } as never
}
const base = { guardId: 'g1', periodStart: '2026-10-01', periodEnd: '2026-10-31', viewerCanOpenInspection: false }

beforeEach(() => {
  adminRpc.mockReset().mockResolvedValue({ data: [], error: null })
  sessionRpc.mockReset().mockResolvedValue({ data: [], error: null })
})

describe('loadDeviationsForGuard: streak scope', () => {
  it('reads the streaks through the viewer session (row-scoped RPC) below the admin tier, never the service key', async () => {
    await loadDeviationsForGuard({ supabase: stub(), ...base, rowScopedStreaks: true })
    expect(sessionRpc).toHaveBeenCalledWith('get_consecutive_streaks', expect.objectContaining({ p_guard_id: 'g1' }))
    expect(adminRpc).not.toHaveBeenCalled()
  })
  it('keeps the unscoped service read for the admin tier', async () => {
    await loadDeviationsForGuard({ supabase: stub(), ...base, rowScopedStreaks: false })
    expect(adminRpc).toHaveBeenCalledWith('get_consecutive_streaks', expect.objectContaining({ p_guard_id: 'g1' }))
    expect(sessionRpc).not.toHaveBeenCalled()
  })
  // R2-F3: the service-key read is an explicit choice, never the default of an omitted flag (no type error, no failing test for a new
  // caller that forgets it). The type requires the flag; a caller that gets past the type (any / JS) is refused, not served unscoped.
  it('refuses to read at all when the flag is omitted (never defaults to the unscoped service key)', async () => {
    await expect(loadDeviationsForGuard({ supabase: stub(), ...base } as never)).rejects.toThrow(/rowScopedStreaks/)
    expect(adminRpc).not.toHaveBeenCalled()
    expect(sessionRpc).not.toHaveBeenCalled()
  })
})
