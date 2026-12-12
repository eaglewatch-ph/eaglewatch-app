import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('../actions', () => ({
  upsertAllowance: vi.fn(), copyFromDetachment: vi.fn(), bulkPasteAllowance: vi.fn(), promoteGuard: vi.fn(),
}))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({ useDisplayPrefs: () => ({ tableDensity: 'comfortable' }) }))
vi.mock('@/app/dashboard/admin/clients/detachments/EmployeeCombo', () => ({ EmployeeCombo: () => <div data-testid="combo" /> }))

import SupervisorsTable from '../SupervisorsTable'
import AllowanceTable from '../AllowanceTable'
import { TooltipProvider } from '@/components/ui/tooltip'

afterEach(cleanup)

const hasAll = (el: Element, ...tokens: string[]) => tokens.every((t) => el.className.split(/\s+/).includes(t))

describe('Supervisors table on a phone', () => {
  const render1 = () => render(
    <SupervisorsTable
      detachmentId="d1"
      options={[{ id: 'e1', full_name: 'Ana Cruz', employee_type: 'supervisor', guard_code: null, position: 'Supervisor', start_date: '2026-01-01', status: 'on_duty', awol_notice_sequence: null }]}
      defaultAssigned={[{ employee_id: 'e1', position: 'Supervisor', shift: 'DS', promotion_order_label: '', start_date: '2026-01-01' }] as never}
      postedUnassigned={[]}
      today="2026-10-14"
    />,
  )
  it('wraps its title + actions under each other instead of squeezing the title', () => {
    render1()
    const title = screen.getByRole('heading', { name: 'Supervisors / Security Assistants' })
    const header = title.parentElement!.parentElement!
    expect(hasAll(header, 'flex', 'flex-wrap')).toBe(true)
    expect(hasAll(screen.getByText('+ Add Supervisor').parentElement!, 'flex-wrap')).toBe(true)
  })
  it('pins the Person column (header and cells) while the table scrolls sideways', () => {
    render1()
    const th = screen.getByRole('columnheader', { name: 'Person' })
    expect(hasAll(th, 'sticky', 'left-0', 'bg-gray-50')).toBe(true)
    const td = screen.getByTestId('combo').closest('td')!
    expect(hasAll(td, 'sticky', 'left-0', 'bg-white')).toBe(true)
  })
})

describe('Allowance table on a phone', () => {
  const row = {
    detachment_id: 'd1', employee_id: 'e1', position: 'Supervisor', shift: 'DS', full_name: 'Ana Cruz', guard_code: 'G1',
    client_subsidized: null, agency_subsidized: null, count_override: null, standard_override: null,
    handled: null, standard: null, total_actual: null, excess_lacking: null,
  }
  const render2 = () => render(
    <TooltipProvider>
      <AllowanceTable rows={[row] as never} headcount={{ ds_count: 1, ns_count: 1 } as never} tiers={[]} detachmentId="d1" />
    </TooltipProvider>,
  )
  it('lets the toolbar wrap under the title', () => {
    render2()
    const bulk = screen.getByRole('button', { name: 'Bulk paste' })
    expect(hasAll(bulk.parentElement!, 'flex-wrap')).toBe(true)
    expect(bulk.parentElement!.className).not.toMatch(/\bshrink-0\b/)
    expect(hasAll(bulk.parentElement!.parentElement!, 'flex-wrap')).toBe(true)
  })
  it('pins the Person column', () => {
    render2()
    expect(hasAll(screen.getByRole('columnheader', { name: 'Person' }), 'sticky', 'left-0')).toBe(true)
    expect(hasAll(screen.getByText('Ana Cruz').closest('td')!, 'sticky', 'left-0')).toBe(true)
  })
})
