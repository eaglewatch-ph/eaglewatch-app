import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

// The review form follows `canReview` (admin tier AND write access to reports-sa, decided by the
// page); `isAdmin` keeps gating delete only. An admin restricted to read-only on the section must
// not be offered the review form, whatever isAdmin says.

vi.mock('@/components/reports/ReviewActions', () => ({ default: () => <div data-testid="review-form" /> }))
vi.mock('@/components/reports/PhotoInput', () => ({ default: () => null }))
vi.mock('@/components/PhotoLightbox', () => ({ default: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/inspection/InspectionShareLinkDialog', () => ({ InspectionShareLinkDialog: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/inspection/InspectionLiveLinkChip', () => ({ InspectionLiveLinkChip: () => null }))
vi.mock('../../actions', () => ({ reviewSAInspectionDet: vi.fn(), updateSAInspectionDet: vi.fn() }))
vi.mock('../PsDetInspectionDeleteButton', () => ({ default: () => <div data-testid="delete-button" /> }))
vi.mock('next/image', () => ({ default: () => null }))

import PsDetInspectionDetail from '../PsDetInspectionDetail'

const report = {
  id: 'ps-1', detachment_id: 'd1', submitted_at: '2026-09-01T02:00:00Z', review_status: 'pending',
  security_hazards_notes: null, remarks: null, reviewer_notes: null, time_in: null, time_out: null,
  travel_time_mins: null, time_spent_mins: null, total_violations: 0, photo_url: null,
  detachments: { name: 'Site A' }, security_assistants: { full_name: 'SA One' },
}
const renderPs = (over: Record<string, unknown>) =>
  render(<PsDetInspectionDetail {...({ report, isAdmin: false, canReview: false, canEdit: false, detachments: [], shareLinkLive: false, ...over } as unknown as React.ComponentProps<typeof PsDetInspectionDetail>)} />)

afterEach(cleanup)

describe('PsDetInspectionDetail review form', () => {
  it('shows the review form when the viewer can review', () => {
    renderPs({ isAdmin: true, canReview: true })
    expect(screen.getByTestId('review-form')).toBeTruthy()
  })

  it('hides the review form for an admin restricted to read-only (isAdmin true, canReview false), delete stays', () => {
    renderPs({ isAdmin: true, canReview: false })
    expect(screen.queryByTestId('review-form')).toBeNull()
    expect(screen.getByTestId('delete-button')).toBeTruthy()
  })

  it('hides the review form for a non-admin', () => {
    renderPs({ isAdmin: false, canReview: false, canEdit: true })
    expect(screen.queryByTestId('review-form')).toBeNull()
  })
})
