import { describe, expect, it, vi, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn(), readParams: vi.fn(), hrefWith: vi.fn() }) }))
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/dashboard/admin/clients/detachments/det-1',
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-10-14' }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))
vi.mock('../actions', () => ({ upsertAllowance: vi.fn(), copyFromDetachment: vi.fn(), bulkPasteAllowance: vi.fn(), promoteGuard: vi.fn() }))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({ useDisplayPrefs: () => ({ tableDensity: 'comfortable' }) }))
vi.mock('@/app/dashboard/admin/clients/detachments/EmployeeCombo', () => ({ EmployeeCombo: () => null }))

import SupervisorsTable from '../SupervisorsTable'

afterEach(cleanup)

const OPTIONS = [
  { id: 'e1', full_name: 'Ana Cruz', employee_type: 'supervisor' as const, guard_code: null, position: 'Supervisor', start_date: '2026-01-01', status: 'on_duty', awol_notice_sequence: null },
]
const SAVED = [{ employee_id: 'e1', position: 'Supervisor', shift: 'DS', promotion_order_label: '', start_date: '2026-01-01' }]

describe('Print Promotion Order link', () => {
  it('is shown when the detachment has saved assignments', () => {
    render(<SupervisorsTable detachmentId="det-1" options={OPTIONS} defaultAssigned={SAVED as never} today="2026-10-14" />)
    expect(screen.getByRole('link', { name: /Print Promotion Order/ })).toHaveAttribute('href', expect.stringContaining('/det-1/promotion-order?print=1'))
  })
  it('is hidden when no assignments are saved (the order would be an empty sheet)', () => {
    render(<SupervisorsTable detachmentId="det-1" options={OPTIONS} defaultAssigned={[]} today="2026-10-14" />)
    expect(screen.queryByRole('link', { name: /Print Promotion Order/ })).toBeNull()
  })
})
