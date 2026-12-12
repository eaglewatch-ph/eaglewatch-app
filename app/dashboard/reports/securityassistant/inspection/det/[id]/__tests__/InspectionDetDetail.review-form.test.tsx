import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

// The review form follows `canReview` (admin tier AND write access to reports-sa, decided by the
// page), not a bare admin flag: the same gate the review action enforces, so the UI never offers
// what the server refuses.

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteInspectionsDet: vi.fn() }))
vi.mock('../../actions', () => ({ reviewSAInspectionDet: vi.fn(), updateSAInspectionDet: vi.fn() }))
vi.mock('@/components/reports/ReviewActions', () => ({ default: () => <div data-testid="review-form" /> }))
vi.mock('@/components/reports/PhotoInput', () => ({ default: () => null }))
vi.mock('@/components/PhotoLightbox', () => ({ default: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/inspection/InspectionShareLinkDialog', () => ({ InspectionShareLinkDialog: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/inspection/InspectionLiveLinkChip', () => ({ InspectionLiveLinkChip: () => null }))
vi.mock('next/image', () => ({ default: () => null }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }))

import InspectionDetDetail from '../InspectionDetDetail'

const record = {
  id: 'det-1', detachment_id: 'd1', submitted_at: '2026-09-01T02:00:00Z', review_status: 'pending',
  security_hazards_notes: null, remarks: null, reviewer_notes: null, time_in: null, time_out: null,
  travel_time_mins: null, time_spent_mins: null, total_violations: 0, photo_url: null,
  detachments: { name: 'Site A' }, security_assistants: { full_name: 'SA One' },
}
const renderDet = (over: Record<string, unknown>) =>
  render(<InspectionDetDetail {...({ record, canReview: false, canEdit: false, detachments: [], kind: 'det', ...over } as unknown as React.ComponentProps<typeof InspectionDetDetail>)} />)

afterEach(cleanup)

describe('InspectionDetDetail review form', () => {
  it('shows the review form when the viewer can review', () => {
    renderDet({ canReview: true })
    expect(screen.getByTestId('review-form')).toBeTruthy()
  })

  it('hides the review form when the viewer cannot review (non-admin, or an admin restricted to read-only)', () => {
    renderDet({ canReview: false })
    expect(screen.queryByTestId('review-form')).toBeNull()
  })

  it('an edit right alone (submitting SA) does not show the review form', () => {
    renderDet({ canReview: false, canEdit: true })
    expect(screen.queryByTestId('review-form')).toBeNull()
  })
})
