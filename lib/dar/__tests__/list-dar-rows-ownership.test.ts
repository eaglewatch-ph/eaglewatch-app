// listDarRows only looks up "is today DAR-owned" when the caller opts in (the admin DAR
// dashboard, which renders the hours tag). Every other caller must skip the admin RPC.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { adminRpc } = vi.hoisted(() => ({ adminRpc: vi.fn() }))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: adminRpc }) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-08' }))

// Every read resolves to "no rows" except the detachments list; any chain method returns the
// same thenable, so the loader's many queries need no per-table setup.
const DET = { id: 'd1', name: 'Store One', batch_id: null, is_dar_enabled: true, dar_owns_hours_from: '2026-10-01', client_id: null, duty_ds_start: null, duty_ns_start: null, store_group: null, clients: null }
function chain(table: string): unknown {
  const result = { data: table === 'detachments' ? [DET] : [], error: null }
  const q: unknown = new Proxy(function () {}, {
    get(_t, prop) {
      if (prop === 'then') return (resolve: (v: unknown) => void) => resolve(result)
      return () => q
    },
  })
  return q
}
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (t: string) => chain(t),
    rpc: () => Promise.resolve({ data: [], error: null }),
  }),
}))

import { listDarRows } from '@/lib/dar/list-dar-rows'

beforeEach(() => {
  adminRpc.mockReset()
  adminRpc.mockResolvedValue({ data: [{ detachment_id: 'd1', work_date: '2026-10-08' }], error: null })
})

describe('listDarRows — ownership lookup is opt-in', () => {
  it('a caller without includeOwnership makes no dar_owned_dates call and gets dar_hours_owned_today=false', async () => {
    const rows = await listDarRows({ date: '2026-10-08', today: '2026-10-08', enrollmentFilter: 'enrolled-only' })
    expect(rows).toHaveLength(1)
    expect(adminRpc).not.toHaveBeenCalled()
    expect(rows[0].dar_hours_owned_today).toBe(false)
    expect(rows[0].dar_owns_hours_from).toBe('2026-10-01')
  })

  it('includeOwnership makes ONE call over the listed ids for request-today and fills the flag', async () => {
    const rows = await listDarRows({ date: '2026-09-15', today: '2026-10-08', enrollmentFilter: 'enrolled-only', includeOwnership: true })
    expect(adminRpc).toHaveBeenCalledTimes(1)
    expect(adminRpc).toHaveBeenCalledWith('dar_owned_dates', { p_detachment_ids: ['d1'], p_from: '2026-10-08', p_to: '2026-10-08' })
    expect(rows[0].dar_hours_owned_today).toBe(true)
  })
})
