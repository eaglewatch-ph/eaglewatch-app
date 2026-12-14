import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup, within, fireEvent } from '@testing-library/react'

const h = vi.hoisted(() => ({ rows: [] as unknown[], failNext: false, calls: 0 }))
vi.mock('@/lib/allowance/cross-detachment-actions', () => ({
  fetchCrossDetachmentAllowance: async () => {
    h.calls += 1
    if (h.failNext) { h.failNext = false; throw new Error('network down') }
    return { rows: h.rows }
  },
}))
vi.mock('@/lib/ui/stream-settled', () => ({ whenStreamSettled: async () => undefined }))
// The table and the phone cards both render under jsdom (no CSS); this test is about the rows' values, so only the table.
vi.mock('@/components/cards/responsive-table', async () => (await import('@/__tests__/helpers/responsive-table-desktop')).desktopOnly())
import AllowanceAcrossDetachmentsClient from '../AllowanceAcrossDetachmentsClient'

afterEach(() => { cleanup(); h.failNext = false; h.calls = 0 })
const base = { position: 'Detachment Commander', shift: null, count_override: null, standard_override: null }
h.rows = [
  { ...base, detachment_id: 'omega', detachment_name: 'Omega Ortigas', client_subsidized: null, agency_subsidized: null,
    handled: 24, standard: '3000', total_actual: 2700, excess_lacking: -300, own_total_actual: null,
    pool: { kind: 'main-pooled', subCount: 1, members: [], pooled: { ds_count: 8, ns_count: 17 },
      included: [{ detachment_id: 's36', name: '36th Site', total_actual: 2700 }], included_total: 2700, actual_client: 2700, actual_agency: null } },
  { ...base, detachment_id: 's36', detachment_name: '36th Site', client_subsidized: '2700', agency_subsidized: null,
    handled: null, standard: null, total_actual: null, excess_lacking: null, own_total_actual: 2700,
    pool: { kind: 'counted-on-main', mainId: 'omega', mainName: 'Omega Ortigas', own_total_actual: 2700 } },
]

describe('employee page allowance table on a pool', () => {
  it('the main says what it includes; the sub is "Counted on <main>" and keeps its own recorded total', async () => {
    render(<AllowanceAcrossDetachmentsClient employeeId="dc" />)
    const link = await screen.findByText('Counted on Omega Ortigas')
    expect(link.closest('a')?.getAttribute('href')).toBe('/dashboard/admin/clients/detachments/omega?tab=supervisors')
    expect(await screen.findByText(/includes .*2,700 recorded on 36th Site/)).toBeTruthy()
    const subRow = link.closest('tr') as HTMLElement
    const cells = within(subRow).getAllByRole('cell').map((c) => c.textContent ?? '')
    expect(cells[7]).toMatch(/2,700/)            // Total = what was recorded on this row
    expect(cells[8]).toBe('—')                   // Excess
  })

  // Catches: a transient load failure leaving the panel stuck on "couldn't load" until the whole page is reloaded.
  it('a load failure shows Try again; clicking it runs the load again and shows the rows', async () => {
    h.failNext = true
    render(<AllowanceAcrossDetachmentsClient employeeId="dc" />)
    expect(await screen.findByText(/Couldn't load the allowance across detachments/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Counted on Omega Ortigas')).toBeTruthy()
    expect(h.calls).toBe(2)
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  })
})
