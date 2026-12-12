import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'
vi.mock('../actions', () => ({ upsertAllowance: vi.fn() }))
import { upsertAllowance } from '../actions'
import AllowanceRow from '../AllowanceRow'
import { TooltipProvider } from '@/components/ui/tooltip'
import type { ComputedSupervisorRow } from '@/lib/allowance/compute'
import type { RowPoolInfo } from '@/lib/allowance/pool-scope'

afterEach(cleanup)
const base: ComputedSupervisorRow = {
  detachment_id: 'omega', employee_id: 'dc', position: 'Detachment Commander', shift: null, full_name: 'Dee Cee', guard_code: 'G1',
  client_subsidized: null, agency_subsidized: null, count_override: null, standard_override: null,
  handled: null, standard: null, total_actual: null, excess_lacking: null,
}
const mount = (row: ComputedSupervisorRow) => render(
  <TooltipProvider><table><tbody><AllowanceRow row={row} onOpenDrawer={() => {}} /></tbody></table></TooltipProvider>)
const pooled = (over: Partial<Extract<RowPoolInfo, { kind: 'main-pooled' }>> = {}): RowPoolInfo => ({
  kind: 'main-pooled', subCount: 5, members: [], pooled: { ds_count: 8, ns_count: 17 },
  included: [{ detachment_id: 's36', name: '36th Site', total_actual: 2700 }], included_total: 2700, actual_client: 2700, actual_agency: null, ...over,
})

describe('AllowanceRow on a pool', () => {
  it('main row: pooled Handled/Standard and "Actual (pool) … includes ₱2,700 recorded on 36th Site"', () => {
    mount({ ...base, handled: 24, standard: '3000', total_actual: 2700, excess_lacking: -300, pool: pooled() })
    expect(screen.getByText('24')).toBeInTheDocument()
    expect(screen.getByText(/Actual \(pool\).*includes.*2,700.*recorded on 36th Site/)).toBeInTheDocument()
    expect((screen.getByLabelText(/Client subsidized amount for Dee Cee/) as HTMLInputElement).value).toBe('')  // inputs show the row's OWN stored value
  })
  it('counted-on-main sub row: link to the main instead of a Standard, no Excess, still editable', () => {
    mount({ ...base, detachment_id: 's36', client_subsidized: '2700',
      pool: { kind: 'counted-on-main', mainId: 'omega', mainName: 'Omega Ortigas', own_total_actual: 2700 } })
    expect(screen.getByRole('link', { name: /Counted on Omega Ortigas/ })).toHaveAttribute('href', '/dashboard/admin/clients/detachments/omega?tab=supervisors')
    expect((screen.getByLabelText(/Client subsidized amount for Dee Cee/) as HTMLInputElement).value).toBe('2700')
    expect(screen.queryByText('Apply Std')).toBeNull()
  })
  it('sub supervisor not on the main: own scope plus the visible pool note', () => {
    mount({ ...base, detachment_id: 's', handled: 3, pool: { kind: 'sub-own-scope', mainId: 'omega', mainName: 'Omega Ortigas', reason: 'no-main-row' } })
    expect(screen.getByText(/guards are also counted in Omega Ortigas/)).toBeInTheDocument()
  })
  it('Apply Std on a pooled main subtracts what the subs already recorded (agency = 3000 - 1000 - 500)', async () => {
    vi.mocked(upsertAllowance).mockResolvedValue({ ok: true } as never)
    mount({ ...base, handled: 24, standard: '3000', client_subsidized: '1000', total_actual: 1500, excess_lacking: -1500,
      pool: pooled({ included: [{ detachment_id: 's36', name: '36th Site', total_actual: 500 }], included_total: 500, actual_client: 1500 }) })
    fireEvent.click(screen.getByText('Apply Std'))
    await waitFor(() => expect(upsertAllowance).toHaveBeenCalledWith(expect.objectContaining({ agency_subsidized: '1500' })))
  })
  it('Apply Std rounds to centavos: 3000 - 1000.1 - 500.3 is written as 1499.6, not 1499.6000000000001', async () => {
    vi.mocked(upsertAllowance).mockClear()
    vi.mocked(upsertAllowance).mockResolvedValue({ ok: true } as never)
    mount({ ...base, handled: 24, standard: '3000', client_subsidized: '1000.1', total_actual: 1500.4, excess_lacking: -1499.6,
      pool: pooled({ included: [{ detachment_id: 's36', name: '36th Site', total_actual: 500.3 }], included_total: 500.3, actual_client: 1500.4 }) })
    fireEvent.click(screen.getByText('Apply Std'))
    await waitFor(() => expect(upsertAllowance).toHaveBeenCalledTimes(1))
    expect(vi.mocked(upsertAllowance).mock.calls[0][0]).toMatchObject({ agency_subsidized: '1499.6' })
  })
  it('Apply Std is blocked (aria-disabled, explained, no write) when the recorded money already exceeds the Standard', async () => {
    vi.mocked(upsertAllowance).mockClear()
    // Standard 1000, client 800 here + 500 recorded on a sub = 1300 > 1000 -> agency would be -300
    mount({ ...base, handled: 9, standard: '1000', client_subsidized: '800', total_actual: 1300, excess_lacking: 300,
      pool: pooled({ included: [{ detachment_id: 's36', name: '36th Site', total_actual: 500 }], included_total: 500, actual_client: 1300 }) })
    const btn = screen.getByText('Apply Std')
    expect(btn).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(btn)
    expect(upsertAllowance).not.toHaveBeenCalled()
    fireEvent.focus(btn)
    expect((await screen.findAllByText(/Nothing to apply.*including the sub-detachments.*negative/)).length).toBeGreaterThan(0)
  })
  it('a blocked Apply Std also shows its reason as permanent text and points the button at it (no hover needed)', () => {
    mount({ ...base, handled: 9, standard: '1000', client_subsidized: '800', total_actual: 1300, excess_lacking: 300,
      pool: pooled({ included: [{ detachment_id: 's36', name: '36th Site', total_actual: 500 }], included_total: 500, actual_client: 1300 }) })
    const hint = screen.getByTestId('apply-blocked-hint')
    expect(hint.textContent).toBe('Nothing to apply: the recorded amounts (including the sub-detachments) are already above the Standard.')
    expect(screen.getByText('Apply Std')).toHaveAttribute('aria-describedby', hint.id)
  })
  it('an applicable Apply Std carries no blocked hint and no describedby', () => {
    mount({ ...base, handled: 24, standard: '3000', client_subsidized: '1000', total_actual: 1000, excess_lacking: -2000, pool: pooled({ included: [], included_total: 0 }) })
    expect(screen.queryByTestId('apply-blocked-hint')).toBeNull()
    expect(screen.getByText('Apply Std')).not.toHaveAttribute('aria-describedby')
  })
})
