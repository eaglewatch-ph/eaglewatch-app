// @vitest-environment node
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Synthetic data only. The page's own job here: say so when the manual-coverage read failed, instead of showing no stale warning at all.
// The real loadManualCoverage runs against a stubbed client, so the test sees what the page does with a genuinely failed read.
const h = vi.hoisted(() => ({
  loadStats: vi.fn(),
  loadImportState: vi.fn(),
  coverage: vi.fn(),
  table: vi.fn(),
}))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: () => ({ select: () => ({ in: async () => h.coverage() }) }) }),
}))
vi.mock('@/lib/deployment-stats/load', async (orig) => ({
  ...(await orig<typeof import('@/lib/deployment-stats/load')>()),
  loadStats: h.loadStats,
  loadImportState: h.loadImportState,
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-11' }))
vi.mock('@/lib/deployment-stats/summary-table', () => ({ buildSummaryTable: () => ({}) }))
vi.mock('@/components/admin/deployment-stats/StatsFilterBar', () => ({ StatsFilterBar: () => null }))
vi.mock('@/components/admin/deployment-stats/SummaryTableView', () => ({
  SummaryTableView: (p: { staleManual: unknown[] }) => {
    h.table(p)
    return <div data-testid="table" data-stale={p.staleManual.length} />
  },
}))

import Page from '../page'

const render = async () => renderToStaticMarkup(await Page({ searchParams: Promise.resolve({}) }))

beforeEach(() => {
  h.loadStats.mockReset().mockResolvedValue([])
  h.loadImportState.mockReset().mockResolvedValue([])
  h.coverage.mockReset().mockReturnValue({ data: [], error: null })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('Daily Report page', () => {
  it('a failed manual-coverage read says it could not check the hand-entered figures (never a silent "all fresh")', async () => {
    h.coverage.mockReturnValue({ data: null, error: { message: 'down' } })
    const html = await render()
    expect(html).toContain("Couldn&#x27;t check when the hand-entered figures were last updated.")
    expect(h.table).toHaveBeenLastCalledWith(expect.objectContaining({ manualFreshness: {} }))
  })

  it('a good read shows no such warning', async () => {
    expect(await render()).not.toContain('last updated')
  })
})
