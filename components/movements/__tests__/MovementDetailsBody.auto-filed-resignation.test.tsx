// @vitest-environment jsdom
//
// Catches (#2607 round 1, R1-B8): the queue's View sheet and inline panel never passed canActOnAutoFiledResignation, so a permitted Deployment
// editor lost Acknowledge / Cancel on an auto-filed Resignation there; and the Calendar's day panel dropped submitted_by (the row looked
// person-filed, so anyone with Deployment edit got ordinary actions, Flag included). The Change Status block is the one write surface these
// paths render; MovementStatusActions is stubbed to a marker.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null }) }) }),
    }),
  }),
}))
vi.mock('@/components/movements/MovementStatusActions', () => ({
  default: (p: { autoFiledResignation?: boolean }) => <div data-testid="status-actions" data-auto={String(!!p.autoFiledResignation)} />,
}))
vi.mock('@/components/training/TrainingEligibilityWarning', () => ({ default: () => null }))

import MovementExpandedPanel from '../MovementExpandedPanel'
import MovementViewSheet from '../MovementViewSheet'
import DayPanel from '@/app/dashboard/admin/deployment/guard-movement/calendar/DayPanel'
import { RESIGNATION_SWEEP_NOTES_PREFIX } from '@/lib/movements/system-filed'
import { SYSTEM_ACTOR_ID } from '@/lib/system-actor'

afterEach(cleanup)
Element.prototype.scrollIntoView = vi.fn()   // jsdom has none; the day panel scrolls itself into view

const ROW = {
  id: 'm1', movement_type: 'resigned', review_status: 'pending', guard_id: 'g1', guard_name: 'Guard One', guard_code: 'G-1',
  detachment_id: 'd1', detachment_name: 'Main Gate', created_at: '2026-12-01T00:00:00Z', effective_date: '2026-11-30', expected_return: null,
  supervisor_name: 'System', submitted_by: SYSTEM_ACTOR_ID, submitted_by_admin: false,
  notes: `${RESIGNATION_SWEEP_NOTES_PREFIX} (30 Nov 2026)`, reviewer_notes: null, photo_urls: [],
} as never

describe('auto-filed Resignation: the sheet, the inline panel and the calendar day panel use the viewer permission', () => {
  it('inline panel: a permitted editor gets the change-status block, an unpermitted one (flag absent) does not', () => {
    render(<MovementExpandedPanel row={ROW} canEdit canActOnAutoFiledResignation />)
    expect(screen.getByTestId('status-actions').getAttribute('data-auto')).toBe('true')
    cleanup()
    render(<MovementExpandedPanel row={ROW} canEdit />)
    expect(screen.queryByTestId('status-actions')).toBeNull()
  })

  it('View sheet: a permitted editor gets the change-status block, an unpermitted one does not', async () => {
    const u = userEvent.setup()
    render(<MovementViewSheet row={ROW} canEdit canActOnAutoFiledResignation />)
    await u.click(screen.getByRole('button', { name: /View/ }))
    expect(screen.getByTestId('status-actions').getAttribute('data-auto')).toBe('true')
    cleanup()
    render(<MovementViewSheet row={ROW} canEdit />)
    await u.click(screen.getByRole('button', { name: /View/ }))
    expect(screen.queryByTestId('status-actions')).toBeNull()
  })

  it('calendar day panel: a row that keeps submitted_by is treated as auto-filed (actions only for the permitted)', async () => {
    const u = userEvent.setup()
    const noop = () => {}
    render(<DayPanel dayIso="2026-11-30" rows={[ROW]} canEdit canActOnAutoFiledResignation onClose={noop} />)
    await u.click(screen.getByRole('button', { name: /Guard One/ }))
    expect(screen.getByTestId('status-actions').getAttribute('data-auto')).toBe('true')
    cleanup()
    render(<DayPanel dayIso="2026-11-30" rows={[ROW]} canEdit onClose={noop} />)
    await u.click(screen.getByRole('button', { name: /Guard One/ }))
    expect(screen.queryByTestId('status-actions')).toBeNull()
  })
})
