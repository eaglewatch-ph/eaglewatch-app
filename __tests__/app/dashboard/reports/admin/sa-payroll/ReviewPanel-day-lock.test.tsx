import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
vi.mock('@/app/dashboard/reports/admin/sa-payroll/actions', () => ({ reviewSAPayroll: vi.fn(), sendBackSAPayroll: vi.fn(), deleteSAPayroll: vi.fn() }))
import ReviewPanel from '@/app/dashboard/reports/admin/sa-payroll/[id]/ReviewPanel'

const props = { payrollDmcId: 'dmc-1', status: 'pending' as const, reviewerNotes: null, submittedAt: '2026-05-04T00:00:00Z', canReview: true, canDelete: true }
describe('ReviewPanel — day-review lock', () => {
  it('days remaining -> Approve disabled with "Review N more days to approve" (singular for 1); Deny and Send back stay available', () => {
    const { rerender } = render(<ReviewPanel {...props} daysToReview={{ remaining: 4 }} />)
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled()
    expect(screen.getByText('Review 4 more days to approve')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Approve' })).toHaveAccessibleDescription('Review 4 more days to approve')
    expect(screen.getByRole('button', { name: 'Deny' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Send back for re-editing' })).toBeEnabled()
    rerender(<ReviewPanel {...props} daysToReview={{ remaining: 1 }} />)
    expect(screen.getByText('Review 1 more day to approve')).toBeInTheDocument()
  })
  it('none remaining -> Approve enabled, no lock text', () => {
    render(<ReviewPanel {...props} daysToReview={{ remaining: 0 }} />)
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled()
    expect(screen.queryByText(/more day/)).toBeNull()
  })
  it('unverifiable -> Approve disabled (fail closed) with the reload copy', () => {
    render(<ReviewPanel {...props} daysToReview={{ unavailable: true }} />)
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled()
    expect(screen.getByText("Day reviews couldn't be checked — reload the page.")).toBeInTheDocument()
  })
  it('absent prop (draft / approved / other callers) -> unchanged behaviour', () => {
    render(<ReviewPanel {...props} />)
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled()
  })
})
