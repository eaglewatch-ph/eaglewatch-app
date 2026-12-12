// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Synthetic data only. Every read is mocked: the question is which day each read is bounded to.
const h = vi.hoisted(() => ({
  loadStats: vi.fn(),
  loadImportState: vi.fn(),
  rpc: vi.fn(),
  lte: vi.fn(),
}))

vi.mock('./load', () => ({ loadStats: h.loadStats, loadImportState: h.loadImportState }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    rpc: h.rpc,
    from: () => ({ select: () => ({ gte: () => { const q = { order: () => q, lte: (...a: unknown[]) => { h.lte(...a); return q } }; return q } }) }),
  })),
}))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({
  fetchAllRows: vi.fn(async (build: () => unknown) => { build(); return [] }),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-11' }))

import { loadKpiAppFill } from './kpi-fill-load'

beforeEach(() => {
  vi.clearAllMocks()
  h.loadStats.mockResolvedValue([])
  h.loadImportState.mockResolvedValue([])
  h.rpc.mockResolvedValue({ data: [], error: null })
})

describe('loadKpiAppFill', () => {
  it('reads as of `today` when no cutoff is given', async () => {
    const fill = await loadKpiAppFill(undefined, '2026-11-11')
    expect(h.loadStats.mock.calls[0][0].to).toBe('2026-11-11')
    expect(h.rpc).toHaveBeenCalledWith('doc201_expired_history', expect.objectContaining({ p_today: '2026-11-11' }))
    expect(h.loadImportState.mock.calls[0][1]).toBe('2026-11-11')
    expect(h.lte).not.toHaveBeenCalled()
    expect(fill.mtdMonth).toBe('2026-11')
  })

  it('a cutoff bounds the daily rows, the import state, the IDOF ledger and the expired-documents expiry dates (the report\'s last day included), while `today` still picks the preview month', async () => {
    const fill = await loadKpiAppFill(undefined, '2026-11-11', '2026-11-10')
    expect(h.loadStats.mock.calls[0][0].to).toBe('2026-11-10')
    expect(h.rpc).toHaveBeenCalledWith('doc201_expired_history', expect.objectContaining({ p_today: '2026-11-11' }))
    // p_today is an EXCLUSIVE bound (expiry_date < p_today): the day after the cutoff keeps the cutoff day's expiries in
    expect(h.loadImportState.mock.calls[0][1]).toBe('2026-11-10')
    expect(h.lte).toHaveBeenCalledWith('start_date', '2026-11-10')
    // `today` (not the cutoff) still decides which month is the month-to-date preview
    expect(fill.mtdMonth).toBe('2026-11')
    expect(fill.lastElapsedMonth).toBe('2026-10')
  })
})
