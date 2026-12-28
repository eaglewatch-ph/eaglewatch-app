import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
vi.mock('@/components/admin/AllowanceHistoryChart', () => ({ default: () => null }))
vi.mock('@/components/ui/sheet', async () => {
  const { createElement: h, Fragment } = await import('react')
  const pass = ({ children }: { children?: unknown }) => h(Fragment, null, children as never)
  return { Sheet: pass, SheetContent: pass, SheetHeader: pass, SheetTitle: pass, SheetDescription: pass }
})
import AllowanceMathDrawer from '../AllowanceMathDrawer'
import type { ComputedSupervisorRow } from '@/lib/allowance/compute'
import { formatDatePHT } from '@/lib/datetime/pht'

afterEach(cleanup)
const row = (over: Partial<ComputedSupervisorRow>): ComputedSupervisorRow => ({
  detachment_id: 'omega', employee_id: 'dc', position: 'Detachment Commander', shift: null, full_name: 'Dee Cee', guard_code: null,
  client_subsidized: null, agency_subsidized: null, count_override: null, standard_override: null,
  handled: 24, standard: '3000', total_actual: 2700, excess_lacking: -300, ...over,
})
const tiers = [{ version: 1, effective_from: '2024-01-01', effective_to: null, threshold: 21, amount: 3000, per_guard_addl: 100 }]

describe('AllowanceMathDrawer on a pool', () => {
  it('explains pooled Handled: pooled figure, per-member breakdown, distinct-person rule, pooled Actual', () => {
    render(<AllowanceMathDrawer headcount={{ ds_count: 0, ns_count: 0 }} tiers={tiers} onClose={() => {}} row={row({ pool: {
      kind: 'main-pooled', subCount: 2, pooled: { ds_count: 8, ns_count: 17 }, included_total: 2700, actual_client: 2700, actual_agency: null,
      included: [{ detachment_id: 's36', name: '36th Site', total_actual: 2700 }],
      members: [{ id: 'omega', name: 'Omega Ortigas', ds_count: 0, ns_count: 0 }, { id: 's36', name: '36th Site', ds_count: 8, ns_count: 17 }] } })} />)
    expect(screen.getByText(/pooled with 2 sub-detachments/i)).toBeInTheDocument()
    expect(screen.getByText('8 DS + 17 NS =')).toBeInTheDocument()
    expect(screen.getByText(/36th Site: 8 DS \+ 17 NS/)).toBeInTheDocument()
    expect(screen.getByText(/counts once/i)).toBeInTheDocument()
    expect(screen.getByText(/Recorded on 36th Site/)).toBeInTheDocument()
  })
  it('counted-on-main: says where it is judged, hides Handled / tier schedule / Excess', () => {
    render(<AllowanceMathDrawer headcount={{ ds_count: 1, ns_count: 3 }} tiers={tiers} onClose={() => {}} row={row({
      detachment_id: 's36', handled: null, standard: null, total_actual: null, excess_lacking: null, client_subsidized: '2700',
      pool: { kind: 'counted-on-main', mainId: 'omega', mainName: 'Omega Ortigas', own_total_actual: 2700 } })} />)
    expect(screen.getByText(/judged once, on Omega Ortigas/i)).toBeInTheDocument()
    expect(screen.queryByText('Tier schedule')).toBeNull()
    expect(screen.queryByText('Excess / Lacking')).toBeNull()
  })
})

describe('AllowanceMathDrawer for another date', () => {
  // The figure is the headcount AT the review date; calling it today's let an old count be read as the current one.
  it('names the date the headcount is for, not today', () => {
    render(<AllowanceMathDrawer asOf="2026-09-01" headcount={{ ds_count: 1, ns_count: 3 }} tiers={tiers} onClose={() => {}} row={row({})} />)
    const heading = screen.getByRole('heading', { name: /headcount/i })
    expect(heading.textContent).toContain(formatDatePHT('2026-09-01'))
    expect(heading.textContent).not.toMatch(/today/i)
  })
})
