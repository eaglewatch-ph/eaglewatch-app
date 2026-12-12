import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

// One failed read must take down only its own panel, not the whole Overview tab: the Expiring soon and Movement slots catch the throw,
// log a constant message and render their panel with a Retry alert.
const h = vi.hoisted(() => ({
  loadExpiringStrip: vi.fn(async (..._a: unknown[]): Promise<unknown> => {
    throw new Error('boom')
  }),
  loadMovementSummary: vi.fn(async (..._a: unknown[]): Promise<unknown> => {
    throw new Error('boom')
  }),
  batches: { batches: [] as unknown[], failed: false },
}))

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('../cached-loaders', async (orig) => ({
  ...(await orig<object>()),
  loadExpiringStripCached: h.loadExpiringStrip,
  getTypeIdByKeyCached: async () => ({}),
  getCommittedBatchesCached: async () => h.batches.batches,
  getCommittedBatchesResultCached: async () => h.batches,
  loadExpiredHistoryCached: async () => null,
  loadRankedByDetachmentCached: async () => ({ ok: true, rows: [] }),
}))
vi.mock('@/lib/doc201/backlog-target-server', () => ({ loadDoc201Targets: async () => ({ backlog: null, expiring: null }) }))
vi.mock('@/lib/admin-rbac/access', async (orig) => ({ ...(await orig<object>()), getAdminAccess: async () => null }))
vi.mock('../queries', async (orig) => ({ ...(await orig<object>()), loadMovementSummary: h.loadMovementSummary }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}))

import { ExpiringStripSlot, HistorySlot, MovementSlot } from '../OverviewSections'

let errorSpy: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  h.batches = { batches: [], failed: false }
  h.loadMovementSummary.mockClear()
})
afterEach(cleanup)

describe('Overview slots with a failed read', () => {
  it('Expiring soon shows its panel with a load-failed alert and Retry, and logs a constant message', async () => {
    render(await ExpiringStripSlot({ today: '2026-12-07' }))
    expect(screen.getByRole('heading', { level: 2, name: 'Expiring soon' })).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toMatch(/couldn.t load the expiring-soon figures/i)
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(errorSpy).toHaveBeenCalledWith('[doc201] ExpiringStripSlot', { error: expect.any(Error) })
  })

  it('Movement summary shows its panel with a load-failed alert and Retry, and logs a constant message', async () => {
    render(await MovementSlot())
    expect(screen.getByRole('heading', { level: 2, name: 'Movement Summary' })).toBeTruthy()
    // The failure is shown open: the card has no fold toggle that could hide the alert.
    expect(screen.queryByRole('button', { name: /Movement Summary/ })).toBeNull()
    expect(screen.getByRole('alert').textContent).toMatch(/couldn.t load the movement summary/i)
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(errorSpy).toHaveBeenCalledWith('[doc201] MovementSlot', { error: expect.any(Error) })
  })

  it('a failed batch read shows the movement load-failed alert, never the "fewer than two imports" explainer', async () => {
    h.batches = { batches: [], failed: true }
    render(await MovementSlot())
    expect(screen.getByRole('alert').textContent).toMatch(/couldn.t load the movement summary/i)
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(screen.queryByText(/fewer than two/i)).toBeNull()
    expect(h.loadMovementSummary).not.toHaveBeenCalled()
  })

  it('Monthly history survives a failed expiring read: it renders and passes no expiring figures (never zeros)', async () => {
    const el = await HistorySlot({ today: '2026-12-07', scopeDetachment: null, scopeLabel: '', view: 'all' as never, yearParam: undefined })
    expect(el.props.expiringByType).toBeNull()
    expect(errorSpy).toHaveBeenCalledWith('[doc201] HistorySlot', { error: expect.any(Error) })
  })
})
