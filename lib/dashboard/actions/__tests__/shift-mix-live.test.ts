import { describe, it, expect, vi, beforeEach } from 'vitest'

// The admin-home shift-mix cards are pinned to TODAY (D3): they call
// loadShiftRollup(client, CONFIG) with NO options, so a future as-of option can
// never leak into them. Mocks mirror what the two actions really import.
const { loadShiftRollup, loadShiftTrend } = vi.hoisted(() => ({
  loadShiftRollup: vi.fn(),
  loadShiftTrend: vi.fn(),
}))
vi.mock('@/lib/store-shifts/load-shift-rollup', () => ({ loadShiftRollup, loadShiftTrend }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ tag: 'client' }) }))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => undefined }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-06' }))

import { getMcdoShiftMixData } from '../mcdo-shift-mix'
import { getPsShiftMixData } from '../ps-shift-mix'
import { MCDO_CONFIG, PS_CONFIG } from '@/lib/store-shifts/clients'

// Only the fields the two actions read off the rollup.
const roll = {
  summary: { totalPosts: 1, distinctStores: 1 },
  dayPosts: 1,
  nightPosts: 0,
  dq: [],
  agg: {
    manHours: [{ region: 'Combined', cell: { total: 12 } }],
    authManHours: [{ region: 'Combined', cell: { total: 12 } }],
    vacancies: 0,
    relieverTotal: 0,
  },
}

describe('admin-home shift-mix cards stay live (never an as-of date)', () => {
  beforeEach(() => {
    loadShiftRollup.mockReset().mockResolvedValue(roll)
    loadShiftTrend.mockReset().mockResolvedValue([])
  })

  it('McDo card calls loadShiftRollup with (client, MCDO_CONFIG) only', async () => {
    await getMcdoShiftMixData()
    expect(loadShiftRollup).toHaveBeenCalledTimes(1)
    expect(loadShiftRollup.mock.calls[0]).toHaveLength(2)
    expect(loadShiftRollup.mock.calls[0][0]).toEqual({ tag: 'client' })
    expect(loadShiftRollup.mock.calls[0][1]).toBe(MCDO_CONFIG)
    expect(loadShiftTrend).toHaveBeenCalledTimes(1)
    expect(loadShiftTrend.mock.calls[0][0]).toEqual({ tag: 'client' })
    expect(loadShiftTrend.mock.calls[0][1]).toBe(MCDO_CONFIG)
    expect(loadShiftTrend.mock.calls[0][2]).toEqual({ from: '2026-09-07', to: '2026-10-06', regions: 'combined' })
  })

  it('PS card calls loadShiftRollup with (client, PS_CONFIG) only', async () => {
    await getPsShiftMixData()
    expect(loadShiftRollup).toHaveBeenCalledTimes(1)
    expect(loadShiftRollup.mock.calls[0]).toHaveLength(2)
    expect(loadShiftRollup.mock.calls[0][0]).toEqual({ tag: 'client' })
    expect(loadShiftRollup.mock.calls[0][1]).toBe(PS_CONFIG)
    expect(loadShiftTrend).toHaveBeenCalledTimes(1)
    expect(loadShiftTrend.mock.calls[0][0]).toEqual({ tag: 'client' })
    expect(loadShiftTrend.mock.calls[0][1]).toBe(PS_CONFIG)
    expect(loadShiftTrend.mock.calls[0][2]).toEqual({ from: '2026-09-07', to: '2026-10-06', regions: 'combined' })
  })
})
