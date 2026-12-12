import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

const getSaPayrollStatus = vi.fn()
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/dashboard/role-home/fetchers/sa/payroll', () => ({
  getSaPayrollStatus: (...a: unknown[]) => getSaPayrollStatus(...a),
}))

import PayrollStatusCard from '../PayrollStatusCard'

const ctx = { role: 'sa', viewerUserId: 'u1', employeeId: 'e1' } as unknown as RoleHomeContext
const PAYROLL_HREF = '/dashboard/reports/securityassistant/payroll'

beforeEach(() => getSaPayrollStatus.mockReset())

describe('PayrollStatusCard', () => {
  it('unavailable → hero "—", amber "not a zero" text, no status pill, View all kept', async () => {
    getSaPayrollStatus.mockResolvedValue({ unavailable: true })
    render(await PayrollStatusCard({ ctx }))
    expect(screen.getByText(/Couldn.t load your payroll status — this is not a zero\. Open the payroll page\./)).toBeTruthy()
    expect(screen.getByText('—')).toBeTruthy()
    expect(screen.queryByText('Not started')).toBeNull()
    expect(screen.queryByText(/have not submitted your DMC/)).toBeNull()
    expect(document.querySelector(`a[href="${PAYROLL_HREF}"]`)).not.toBeNull()
  })
  it('a real not_started reading still shows the pill and prose', async () => {
    getSaPayrollStatus.mockResolvedValue({
      status: 'not_started', deadlineLabel: null, submittedAt: null,
      owedCount: 0, owedOverdueCount: 0, oldestOwedPeriodId: null, oldestOwedPeriodCode: null,
    })
    render(await PayrollStatusCard({ ctx }))
    expect(screen.getByText('Not started')).toBeTruthy()
    expect(screen.getByText('You have not submitted your DMC for this period.')).toBeTruthy()
    expect(screen.queryByText(/not a zero/)).toBeNull()
  })
})
