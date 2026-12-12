// @vitest-environment jsdom
// The stale manual metrics' names used to be a hover-only title on the link; they now open on a tap.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('@/lib/deployment-stats/load', () => ({
  loadStats: vi.fn().mockResolvedValue([]),
  loadImportState: vi.fn().mockResolvedValue([]),
  loadManualCoverage: vi.fn().mockResolvedValue({ rows: [], failed: false }),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-20' }))
vi.mock('@/lib/deployment-stats/manual-staleness', () => ({
  MANUAL_STALE_DAYS: 14,
  manualFreshness: () => ({}),
  staleManualMetrics: () => [
    { metricKey: 'barracks_occupancy', label: 'Barracks occupancy' },
    { metricKey: 'hr_applied', label: 'HR applied' },
  ],
}))
vi.mock('@/components/dashboard/CardShell', () => ({
  CardShell: ({ children }: { children: React.ReactNode }) => <section>{children}</section>,
}))

import { DeploymentStatsCard } from '../DeploymentStatsCard'

afterEach(cleanup)

describe('DeploymentStatsCard stale manual stats', () => {
  it('names the stale metrics on a tap, and the link carries no hover-only title', async () => {
    const user = userEvent.setup()
    render(await DeploymentStatsCard())
    const link = screen.getByRole('link', { name: /2 manual stats stale/ })
    expect(link.getAttribute('title')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Which manual stats are stale' }))
    const panel = await screen.findByRole('dialog', { name: 'Stale manual statistics' })
    expect(panel.textContent).toContain('Barracks occupancy')
    expect(panel.textContent).toContain('HR applied')
  })
})
