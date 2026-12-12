import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn(), readParams: vi.fn(), hrefWith: vi.fn() }) }))
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/dashboard/admin/clients/detachments/det-1',
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({ useDisplayPrefs: () => ({ tableDensity: 'comfortable' }) }))
vi.mock('@/app/dashboard/admin/clients/detachments/EmployeeCombo', () => ({
  EmployeeCombo: () => <span data-testid="combo" />,
}))
// The modal itself is covered by PromoteGuardModal.slots.test; here it just reports a promotion of whoever the test names.
const promoted = vi.hoisted(() => ({ id: 'e1' }))
vi.mock('../PromoteGuardModal', () => ({
  default: (p: { onPromoted: (e: { id: string; full_name: string; guard_code: string | null; targetType: 'supervisor' | 'sa'; status: string | null }) => void }) => (
    <button type="button" data-testid="fire-promoted" onClick={() => p.onPromoted({ id: promoted.id, full_name: 'X', guard_code: null, targetType: 'supervisor', status: 'on_duty' })}>fire</button>
  ),
}))

import SupervisorsTable from '../SupervisorsTable'

const OPTIONS = [
  { id: 'e1', full_name: 'Ana Cruz', employee_type: 'supervisor' as const, guard_code: null, position: 'Safety Marshal', start_date: '2026-01-01', status: 'on_duty', awol_notice_sequence: null },
]
const rowsFor = (id: string) => document.querySelectorAll(`input[name="supervisor_ids"][value="${id}"]`).length

function renderTable() {
  render(
    <SupervisorsTable detachmentId="det-1" options={OPTIONS}
      defaultAssigned={[{ employee_id: 'e1', position: 'Safety Marshal', shift: 'DS', promotion_order_label: '', start_date: '2026-01-01' }] as never}
      today="2026-10-14" />,
  )
  fireEvent.click(screen.getByRole('button', { name: '+ Promote a guard' }))
  return () => fireEvent.click(screen.getByTestId('fire-promoted'))
}

afterEach(() => { cleanup(); promoted.id = 'e1' })

describe('SupervisorsTable promote (R1-F1)', () => {
  it('a guard who already holds a row on this roster is replaced, not listed twice', () => {
    const fire = renderTable()
    expect(rowsFor('e1')).toBe(1)
    fire()
    expect(rowsFor('e1')).toBe(1)
  })

  it('a guard not yet on the roster is added once', () => {
    promoted.id = 'e9'
    const fire = renderTable()
    fire()
    expect(rowsFor('e9')).toBe(1)
    expect(rowsFor('e1')).toBe(1)
  })
})
