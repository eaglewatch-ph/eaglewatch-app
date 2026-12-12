// The "Next step: Issue Assignment Order" callout deep-links to the movement form, so its CTA follows Deployment edit.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({
  updateMovementReport: vi.fn(),
  updateMovementTypedFields: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/transition-dispatch', () => ({ dispatchMovementTransition: vi.fn() }))
vi.mock('@/lib/movements/form-registry', () => ({ MOVEMENT_FORM_REGISTRY: {} }))

import AdminEditPanel from '../AdminEditPanel'

afterEach(cleanup)

const audit = {
  submittedAt: '2026-10-01T00:00:00Z', submittedByName: 'Sup', submittedByIsAdmin: false,
  reviewedAt: null, reviewedByName: null, reviewedByIsAdmin: false,
  editedAt: null, editedByName: null, editedByIsAdmin: false,
}

function renderPanel(forceReadOnly: boolean) {
  return render(
    <AdminEditPanel
      id="m1"
      forceReadOnly={forceReadOnly}
      userId="u1"
      initial={{
        movement_type: 'request_back_to_duty', detachment_id: 'd1', effective_date: '2026-10-01', expected_return: null,
        notes: null, reviewer_notes: null, review_status: 'acknowledged', applied_to_status: true,
        rbtd_recommendation: 'back_to_duty', rbtd_return_to_office_at: null,
      } as never}
      fullRow={{ guard_id: 'g1', movement_type: 'request_back_to_duty' }}
      detachments={[{ id: 'd1', name: 'Det 1' }]}
      guardMeta={{ full_name: 'G One', guard_code: 'G1', position: 'SG', status: 'on_duty' }}
      supervisorName="Sup"
      createdAt="2026-10-01T00:00:00Z"
      audit={audit}
    />,
  )
}

describe('AdminEditPanel — Create Assignment Order link (Deployment edit)', () => {
  it('offers the link to an editor, prefilled for the guard and detachment', () => {
    renderPanel(false)
    const link = screen.getByRole('link', { name: /Create Assignment Order/ })
    expect(link.getAttribute('href')).toBe('/dashboard/admin/deployment/guard-movement?new=g1&type=assignment_order&det=d1')
  })

  it('keeps the hint but hides the link from a Deployment viewer', () => {
    renderPanel(true)
    expect(screen.getByText('Next step: Issue Assignment Order')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Create Assignment Order/ })).toBeNull()
  })
})
