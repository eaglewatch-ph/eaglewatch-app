import { describe, expect, it, vi } from 'vitest'

// The failure caught: a failed skip-ledger read was logged and ignored, so every skipped record came back on the Pending tab as if nobody
// had reviewed it. A failed read must fail the whole load.
vi.mock('server-only', () => ({}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2027-02-01' }))

import { loadBackfillWorklist } from '../data'

const admin = (failing: string | null) => ({
  from: (table: string) => {
    const b: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'is', 'in', 'order']) b[m] = () => b
    b.range = async () => (table === failing
      ? { data: null, error: { code: '57014', message: 'timeout' }, status: 500 }
      : { data: [], error: null, status: 200 })
    return b
  },
})

describe('loadBackfillWorklist', () => {
  it('loads when every read works', async () => {
    await expect(loadBackfillWorklist(admin(null) as never)).resolves.toBeTruthy()
  })

  it('rejects when the skip-ledger read fails, instead of reclassifying skipped records as Pending', async () => {
    await expect(loadBackfillWorklist(admin('prior_stint_backfill_skips') as never)).rejects.toThrow()
  })
})
