// @vitest-environment jsdom
// "Create Assignment Order →" (acknowledged back-to-duty) deep-links to the movement form: admin AND Deployment edit.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

const FULL = {
  guard_id: 'g1', detachment_id: 'd1', review_status: 'acknowledged',
  rbtd_recommendation: 'back_to_duty', rbtd_return_to_office_at: null,
}
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: FULL }) }) }),
    }),
  }),
}))
vi.mock('@/components/movements/MovementStatusActions', () => ({ default: () => null }))
vi.mock('@/components/training/TrainingEligibilityWarning', () => ({ default: () => null }))

import MovementDetailsBody from '../MovementDetailsBody'

afterEach(cleanup)

const ROW = {
  id: 'm1', movement_type: 'request_back_to_duty', review_status: 'acknowledged', guard_id: 'g1', guard_name: 'Guard One',
  guard_code: 'G-1', detachment_id: 'd1', created_at: '2026-10-09T00:00:00Z', effective_date: '2026-10-09',
  supervisor_name: 'SUP', submitted_by_admin: false, notes: null, reviewer_notes: null, photo_urls: [],
} as never

async function renderBody(over: { canEdit?: boolean; viewerIsAdmin?: boolean }) {
  render(<MovementDetailsBody row={ROW} showHeader={false} compact={false} {...over} />)
  await screen.findByText('Next step: Issue Assignment Order')
}

describe('MovementDetailsBody — Create Assignment Order link (Deployment edit)', () => {
  it('offers it to an admin who can edit Deployment', async () => {
    await renderBody({ canEdit: true, viewerIsAdmin: true })
    expect(screen.getByRole('link', { name: /Create Assignment Order/ }).getAttribute('href'))
      .toBe('/dashboard/admin/deployment/guard-movement?new=g1&type=assignment_order&det=d1')
  })

  it('hides it from a Deployment viewer but keeps the hint', async () => {
    await renderBody({ canEdit: false, viewerIsAdmin: true })
    expect(screen.queryByRole('link', { name: /Create Assignment Order/ })).toBeNull()
  })

  it('still hides it from a non-admin even with canEdit', async () => {
    await renderBody({ canEdit: true, viewerIsAdmin: false })
    expect(screen.queryByRole('link', { name: /Create Assignment Order/ })).toBeNull()
  })

  it('fails closed when a caller does not thread canEdit', async () => {
    await renderBody({})
    expect(screen.queryByRole('link', { name: /Create Assignment Order/ })).toBeNull()
  })
})
