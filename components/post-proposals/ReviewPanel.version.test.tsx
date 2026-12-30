// components/post-proposals/ReviewPanel.version.test.tsx — an approval is held to
// the revision on screen, which the panel's own IDOF link moves.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ReviewPanel } from './ReviewPanel'
import { idofLine, livePost } from '@/lib/post-proposals/test-fixtures'
import type { Proposal } from '@/lib/post-proposals/types'

const actions = vi.hoisted(() => ({ approveProposal: vi.fn(), rejectProposal: vi.fn(), linkProposalIdof: vi.fn() }))
vi.mock('@/lib/post-proposals/actions', () => actions)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), replace: vi.fn(), push: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))

const live = [livePost({ post_code: 'DS-1', shift_filter: 'DS' })]
const proposal: Proposal = {
  id: 'request', detachment_id: 'target', status: 'submitted', proposed_by: 'admin', submitted_at: '2026-09-16T00:00:00Z',
  reviewed_by: null, reviewed_at: null, reject_reason: null, applied_at: null, template_name: null, enable_dar: false,
  idof_entry_id: null, created_at: '2026-09-16T00:00:00Z', updated_at: 'v1',
  items: [{
    clientKey: live[0].id, op: 'update', post_id: live[0].id, expected_updated_at: live[0].updated_at, sort_order: 0,
    post_code: 'DS-1', post_name: 'Renamed', shift_filter: 'DS', command_role: null, days_active: live[0].days_active,
    post_type: 'permanent', area_id: null, area_name: null, ds_start: null, ds_end: null, ns_start: null, ns_end: null, note: null,
  }],
}

afterEach(cleanup)

const panel = (request: Proposal) => (
  <ReviewPanel
    proposal={request} live={live} idofs={[idofLine({ ds: 1 })]} areas={[]} todayStr="2026-09-16"
    idofOptions={[{ id: 'current', label: 'Current IDOF' }, { id: 'other', label: 'Other IDOF' }]} detachmentId="target" canEdit darOn={false}
  />
)

describe('ReviewPanel', () => {
  // Catches: another reviewer's IDOF link arriving with a refresh while the select keeps the old one, so this approval passes the
  // version check and publishes with an IDOF the admin was not shown.
  it('shows the IDOF of a newer version that is not its own link, and approves that', async () => {
    actions.approveProposal.mockResolvedValue({ ok: true, data: { postIds: [] } })
    const { rerender } = render(panel({ ...proposal, idof_entry_id: 'current' }))
    rerender(panel({ ...proposal, idof_entry_id: 'other', updated_at: 'v9' }))
    expect(screen.getByLabelText('Linked IDOF')).toHaveValue('other')
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(actions.approveProposal).toHaveBeenCalledWith('request', expect.objectContaining({ expectedUpdatedAt: 'v9', idofEntryId: null })))
  })

  // Catches: the approval after linking an IDOF here still sending the version from before the link, so it is refused as "changed".
  // The queue's expanded panel keeps the props it first read, so nothing else brings the new version.
  it('approves at the version its own IDOF link left', async () => {
    actions.linkProposalIdof.mockResolvedValue({ ok: true, data: { updatedAt: 'v2' } })
    actions.approveProposal.mockResolvedValue({ ok: true, data: { postIds: [] } })
    render(panel(proposal))
    fireEvent.change(screen.getByLabelText('Linked IDOF'), { target: { value: 'current' } })
    await waitFor(() => expect(actions.linkProposalIdof).toHaveBeenCalledWith('request', 'current', 'v1'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(actions.approveProposal).toHaveBeenCalledWith('request', expect.objectContaining({ expectedUpdatedAt: 'v2' })))
  })
})
