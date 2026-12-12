import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { buildSaPayrollColumns, buildSaPayrollMobileFields } from '@/app/dashboard/reports/admin/sa-payroll/queue-config'

const footer = (row: unknown) =>
  buildSaPayrollMobileFields({ todayPht: '2026-05-20', dispatch: () => {}, canReview: false, ownSaIds: [] })
    .footer!(row as never, undefined as never)

const base = {
  id: 'd1', queue_status: 'pending', sa_id: 'sa-1', sa_name: 'Claro', sa_guard_code: null, payroll_period_id: 'p1',
  period_code: '0926', period_start: '2026-05-01', period_end: '2026-05-16', period_deadline: null,
  total_mcdo_hours: 40, total_operation_hours: 40, total_admin_hours: 6.5, total_hours: 86.5,
  submitted_at: '2026-05-16T00:00:00Z', reviewed_at: null, reviewer_id: null, reviewer_name: null, reviewer_notes: null,
  provisional: null,
} as const

describe('mobile footer day progress', () => {
  it('pending row shows "Reviewed by you" with the count', () => {
    render(<>{footer({ ...base, dayProgress: { mine: 12, total: 16 } })}</>)
    expect(screen.getByText(/Reviewed by you:/)).toBeInTheDocument()
    expect(screen.getByText('12/16')).toBeInTheDocument()
  })
  it('a failed read (null) shows an unknown dash, never 0/16', () => {
    render(<>{footer({ ...base, dayProgress: null })}</>)
    expect(screen.getByTitle('Review progress unavailable')).toBeInTheDocument()
    expect(screen.queryByText(/0\/16/)).toBeNull()
  })
  it('non-pending rows and rows without progress show nothing', () => {
    render(<>{footer({ ...base, queue_status: 'approved', dayProgress: { mine: 1, total: 16 } })}</>)
    expect(screen.queryByText(/Reviewed by you:/)).toBeNull()
    render(<>{footer({ ...base })}</>)
    expect(screen.queryByText(/Reviewed by you:/)).toBeNull()
  })
})

describe('desktop dayReviews column', () => {
  const cell = (row: unknown) => {
    const cols = buildSaPayrollColumns({ todayPht: '2026-05-20', dispatch: () => {}, canReview: false, ownSaIds: [] } as never)
    return cols.find((c: { id: string }) => c.id === 'dayReviews')!.render(row as never, undefined as never)
  }
  it('sits right after the reviewed column', () => {
    const ids = buildSaPayrollColumns({ todayPht: '2026-05-20', dispatch: () => {}, canReview: false, ownSaIds: [] } as never).map((c: { id: string }) => c.id)
    expect(ids.indexOf('dayReviews')).toBe(ids.indexOf('reviewed') + 1)
  })
  it('pending row shows the count; null shows the unavailable dash', () => {
    render(<>{cell({ ...base, dayProgress: { mine: 3, total: 16 } })}</>)
    expect(screen.getByText('3/16')).toBeInTheDocument()
    render(<>{cell({ ...base, dayProgress: null })}</>)
    expect(screen.getByTitle('Review progress unavailable')).toBeInTheDocument()
  })
  it('non-pending rows show a bare dash even if progress is present', () => {
    render(<>{cell({ ...base, queue_status: 'approved', dayProgress: { mine: 3, total: 16 } })}</>)
    expect(screen.queryByText('3/16')).toBeNull()
    expect(screen.getByText('—')).toBeInTheDocument()
  })
})
