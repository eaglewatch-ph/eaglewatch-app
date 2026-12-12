import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'

// Visit date + times on the detail/edit view: the read-only span, "Date not recorded" for an undated row, the edit form's four fields
// (no Time Spent box), and the fixed copy shown instead of the edit button when the 7-day / period rule would refuse the edit.
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteInspectionsDet: vi.fn() }))
vi.mock('../../actions', () => ({ reviewSAInspectionDet: vi.fn(), updateSAInspectionDet: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }))
vi.mock('@/components/reports/ReviewActions', () => ({ default: () => <div data-testid="review-form" /> }))
vi.mock('@/components/reports/PhotoInput', () => ({ default: () => null }))
vi.mock('@/components/PhotoLightbox', () => ({ default: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/inspection/InspectionShareLinkDialog', () => ({ InspectionShareLinkDialog: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/inspection/InspectionLiveLinkChip', () => ({ InspectionLiveLinkChip: () => null }))
vi.mock('next/image', () => ({ default: () => null }))

import InspectionDetDetail from '../InspectionDetDetail'

const base = {
  id: 'det-1', detachment_id: 'd1', submitted_at: '2026-11-15T02:00:00Z', review_status: 'pending',
  security_hazards_notes: null, remarks: null, reviewer_notes: null,
  visit_date: '2026-11-14', end_date: '2026-11-15', time_in: '23:30:00', time_out: '00:30:00',
  travel_time_mins: 10, time_spent_mins: 60, total_violations: 0, photo_url: null,
  detachments: { name: 'Site A' }, security_assistants: { full_name: 'SA One' },
}
const undated = { ...base, visit_date: null, end_date: null }
const show = (over: { row?: Record<string, unknown>; [k: string]: unknown }) => {
  const { row, ...rest } = over
  return render(<InspectionDetDetail {...({ record: row ?? base, canReview: false, canEdit: false, isAdmin: false, todayPht: '2026-11-17', detachments: [], kind: 'det', ...rest } as unknown as React.ComponentProps<typeof InspectionDetDetail>)} />)
}

afterEach(cleanup)

describe('InspectionDetDetail visit date and times', () => {
  it('a dated row shows the visit date and the span, not the bare Time In / Time Out cards', () => {
    show({})
    const span = screen.getByTestId('visit-span').textContent ?? ''
    expect(span).toContain('11:30 PM')
    expect(span).toContain('12:30 AM')
    expect(span).toContain('overnight')
    expect(screen.queryByText('Time In')).toBeNull()
    expect(screen.queryByTestId('visit-undated')).toBeNull()
    expect(screen.getByText('Time Spent')).toBeTruthy()
  })

  it('an undated row says "Date not recorded" and still shows its times', () => {
    show({ row: undated })
    expect(screen.getByTestId('visit-undated').textContent).toBe('Date not recorded')
    expect(screen.getByText('Time In')).toBeTruthy()
    expect(screen.getByText('23:30')).toBeTruthy()
    expect(screen.queryByTestId('visit-span')).toBeNull()
  })

  it('an open, recent report shows the Edit button and no refusal copy', () => {
    show({ canEdit: true })
    expect(screen.getByText('Edit')).toBeTruthy()
    expect(screen.queryByTestId('edit-blocked')).toBeNull()
  })

  it('more than 7 days old: the fixed copy replaces the Edit button', () => {
    show({ canEdit: true, editBlock: 'too_old' })
    expect(screen.getByTestId('edit-blocked').textContent).toBe('This inspection is more than 7 days old. Ask an admin to change it.')
    expect(screen.queryByText('Edit')).toBeNull()
  })

  it('period submitted or approved: the fixed copy replaces the Edit button', () => {
    show({ canEdit: true, editBlock: 'period_locked' })
    expect(screen.getByTestId('edit-blocked').textContent).toBe("This inspection is in a payroll period that's already submitted or approved. Ask an admin to change it.")
    expect(screen.queryByText('Edit')).toBeNull()
  })

  it('a failed period lookup shows the retry copy, never an edit form', () => {
    show({ canEdit: true, editBlock: 'unknown' })
    expect(screen.getByTestId('edit-blocked').textContent).toBe('Could not check the payroll period right now. Please try again.')
    expect(screen.queryByText('Edit')).toBeNull()
  })

  it('a viewer who cannot edit sees no refusal copy', () => {
    show({ canEdit: false, editBlock: 'too_old' })
    expect(screen.queryByTestId('edit-blocked')).toBeNull()
  })

  it('non-admin edit of a dated row: the four fields are read-only, there is no Time Spent box', () => {
    const { container } = show({ canEdit: true })
    fireEvent.click(screen.getByText('Edit'))
    expect(screen.getByText('Only an admin can change the visit date or times.')).toBeTruthy()
    expect((container.querySelector('input[name="visit_date"]') as HTMLInputElement).readOnly).toBe(true)
    expect((container.querySelector('input[name="time_in"]') as HTMLInputElement).readOnly).toBe(true)
    expect((container.querySelector('input[name="time_out"]') as HTMLInputElement).value).toBe('00:30')
    expect(container.querySelector('input[name="time_spent_mins"]')).toBeNull()
    expect(screen.queryByText('Time Spent (mins)')).toBeNull()
  })

  it('admin edit of a dated row may change the span', () => {
    const { container } = show({ canEdit: true, isAdmin: true })
    fireEvent.click(screen.getByText('Edit'))
    expect((container.querySelector('input[name="visit_date"]') as HTMLInputElement).readOnly).toBe(false)
    expect(screen.queryByText('Only an admin can change the visit date or times.')).toBeNull()
  })

  it('admin edit of an undated row offers "Add visit dates"; a non-admin does not', () => {
    show({ row: undated, canEdit: true, isAdmin: true })
    fireEvent.click(screen.getByText('Edit'))
    expect(screen.getByText('Add visit dates')).toBeTruthy()
    cleanup()
    show({ row: undated, canEdit: true, isAdmin: false })
    fireEvent.click(screen.getByText('Edit'))
    expect(screen.queryByText('Add visit dates')).toBeNull()
  })
})
