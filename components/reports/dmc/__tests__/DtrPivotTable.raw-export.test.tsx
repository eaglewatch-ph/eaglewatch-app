import type { ComponentProps } from 'react'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/reports/dmc',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/dmc-add-guard', () => ({ removeAddedGuard: vi.fn() }))
vi.mock('@/components/reports/AddGuardToDmcModal', () => ({ default: () => null }))
vi.mock('@/components/reports/dmc/SoundoffCellCard', () => ({ default: () => null }))
vi.mock('@/components/reports/dmc/EditCellModal', () => ({ default: () => null }))

import DtrPivotTable from '../DtrPivotTable'

const props = {
  detachmentBlocks: [],
  dates: ['2026-06-01'],
  periodStart: '2026-06-01', periodEnd: '2026-06-15', payrollPeriods: [],
  stats: { totalGuards: 0, totalConfirmed: 0, totalExtensions: 0, unconfirmedCount: 0, needsAttentionCount: 0, editedCount: 0 },
  confirmedDetachmentIds: [], saOptions: [], currentSaFilter: 'sa-1', isAdmin: true,
  currentStatusFilter: 'edited', currentSearch: 'mc do', revalidatePath: '/dashboard/reports/dmc',
  viewer: { userId: 'u1', isAdmin: true, saDetachmentIds: [] },
  soundoffSurface: 'reports-sa' as const,
}
const renderIt = (extra: Record<string, unknown> = {}) =>
  render(<DtrPivotTable {...({ ...props, ...extra } as unknown as ComponentProps<typeof DtrPivotTable>)} />)

afterEach(cleanup)

describe('DtrPivotTable raw-entries export button', () => {
  it('links to the route with the page\'s current filters, next to (not instead of) Export CSV', () => {
    renderIt({ rawExportUrl: '/dashboard/reports/securityassistant/mcdonalds/dtr/export' })
    const link = screen.getByRole('link', { name: 'Export raw entries (CSV)' })
    const u = new URL(link.getAttribute('href')!, 'http://h')
    expect(u.pathname).toBe('/dashboard/reports/securityassistant/mcdonalds/dtr/export')
    expect(Object.fromEntries(u.searchParams)).toEqual({
      periodStart: '2026-06-01', periodEnd: '2026-06-15', sa: 'sa-1', status: 'edited', q: 'mc do',
    })
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeInTheDocument()
  })
  it('is absent when the page passes no route', () => {
    renderIt()
    expect(screen.queryByRole('link', { name: 'Export raw entries (CSV)' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeInTheDocument()
  })
})
