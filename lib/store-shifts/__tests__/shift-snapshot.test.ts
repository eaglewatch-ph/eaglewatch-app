import { describe, it, expect, vi, beforeEach } from 'vitest'

// The nightly snapshot is pinned to TODAY (D3): snapshotShiftMix calls
// loadShiftRollup(admin, config) with NO options, so an as-of option can never
// stamp a past cohort into mcdo_shift_snapshots.
const { loadShiftRollup, upsert, admin } = vi.hoisted(() => {
  const upsert = vi.fn(async () => ({ error: null }))
  return {
    loadShiftRollup: vi.fn(),
    upsert,
    admin: { from: () => ({ upsert }) },
  }
})
vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => admin }))
vi.mock('../load-shift-rollup', () => ({ loadShiftRollup }))

import { snapshotShiftMix } from '../shift-snapshot'
import { MCDO_CONFIG, PS_CONFIG } from '../clients'

// Only the fields buildSnapshotRows reads; one Combined region -> one row.
const roll = {
  refDate: '2026-10-06',
  summary: { regions: [{ region: 'Combined', byHours: new Map([[8, { day: 1, night: 0 }]]) }] },
  agg: {
    manHours: [{ region: 'Combined', cell: { total: 8 } }],
    authManHours: [{ region: 'Combined', cell: { total: 8 } }],
    relievers: [{ region: 'Combined', cell: { total: 0 } }],
  },
  perStore: [],
  dq: [],
}

describe('nightly snapshot stays live (never an as-of date)', () => {
  beforeEach(() => {
    loadShiftRollup.mockReset().mockResolvedValue(roll)
    upsert.mockClear()
  })

  it.each([
    ['McDo', MCDO_CONFIG],
    ['PS', PS_CONFIG],
  ])('%s snapshot calls loadShiftRollup with (admin, config) only', async (_name, config) => {
    const out = await snapshotShiftMix(config)
    expect(out).toEqual({ date: '2026-10-06', rows: 1 })
    expect(loadShiftRollup).toHaveBeenCalledTimes(1)
    expect(loadShiftRollup.mock.calls[0]).toHaveLength(2)
    expect(loadShiftRollup.mock.calls[0][0]).toBe(admin)
    expect(loadShiftRollup.mock.calls[0][1]).toBe(config)
  })
})
