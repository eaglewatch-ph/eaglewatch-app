// components/post-proposals/ProposalEditor.rows.test.tsx — editor behaviour that
// lives in the rows themselves (the other editor tests mock the rows away).
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProposalEditor } from './ProposalEditor'
import { idofLine, livePost } from '@/lib/post-proposals/test-fixtures'
import { DAR_TICK_TEXT } from '@/lib/post-proposals/dar-posts'
import type { Proposal } from '@/lib/post-proposals/types'
import { resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'

const actions = vi.hoisted(() => ({
  saveProposalDraft: vi.fn(), submitProposal: vi.fn(), applyProposalChanges: vi.fn(), withdrawProposal: vi.fn(), reopenFromRejected: vi.fn(),
}))
vi.mock('@/lib/post-proposals/actions', () => actions)
const posts = vi.hoisted(() => ({ moveDetachmentPost: vi.fn() }))
vi.mock('@/app/dashboard/admin/clients/detachments/[id]/posts/actions', () => posts)
const nav = vi.hoisted(() => ({ refresh: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: nav.refresh, replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/dashboard/admin/clients/detachments/target/posts',
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))
vi.mock('./SeedFromIdofDialog', () => ({ SeedFromIdofDialog: () => null }))
vi.mock('./PasteDialog', () => ({ PasteDialog: () => null }))
vi.mock('./CloneFromDetachmentDialog', () => ({ CloneFromDetachmentDialog: () => null }))
vi.mock('./TemplateMenu', () => ({ TemplateMenu: () => null }))

const dutyWindows = { duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null }
const live = [
  livePost({ post_code: 'DS-1', shift_filter: 'DS', display_order: 10, ds_start: '07:00:00', ds_end: '19:00:00' }),
  livePost({ post_code: 'DS-2', shift_filter: 'DS', display_order: 20 }),
]

function renderEditor(overrides: Partial<React.ComponentProps<typeof ProposalEditor>> = {}) {
  return render(
    <ProposalEditor
      live={live} idofs={[]} areas={[]} dutyWindows={dutyWindows}
      proposal={null} mode="admin" todayStr="2026-09-16"
      detachmentId="target" detachmentName="Target" latestRejected={null}
      {...overrides}
    />,
  )
}

const button = (name: string) => screen.getByRole('button', { name })
const moveButtons = () => screen.queryAllByRole('button', { name: /^Move / })

beforeEach(() => { vi.clearAllMocks(); stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('ProposalEditor — rows while a write is running', () => {
  // Catches: the busy flag was passed to the rows as "read-only", so every post's hours turned from inputs into text for the length of a save and back.
  it('keeps the hours inputs and disables them', async () => {
    actions.saveProposalDraft.mockReturnValue(new Promise(() => {}))
    renderEditor()
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await waitFor(() => expect(actions.saveProposalDraft).toHaveBeenCalled())
    expect(screen.getByLabelText('Day-shift start')).toBeDisabled()
    expect(screen.getByLabelText('Day-shift end')).toBeDisabled()
  })
})

describe('ProposalEditor — moving posts', () => {
  // Catches: a supervisor, or an admin without clients edit, being offered a button the server refuses.
  it('offers no move buttons without the right to reorder', () => {
    renderEditor()
    expect(moveButtons()).toHaveLength(0)
  })

  it('moves an existing post, with the ends disabled', async () => {
    posts.moveDetachmentPost.mockResolvedValue({ ok: true })
    renderEditor({ canReorder: true })
    expect(button('Move DS-1 up')).toBeDisabled()
    expect(button('Move DS-2 down')).toBeDisabled()
    fireEvent.click(button('Move DS-2 up'))
    await waitFor(() => expect(posts.moveDetachmentPost).toHaveBeenCalledWith(live[1].id, 'up'))
  })

  // Catches: a move bumps the posts' updated_at, so a change still waiting on them is then refused as stale.
  it('is off, with the reason, while there are unsaved changes', () => {
    renderEditor({ canReorder: true })
    fireEvent.click(button('+ Add row'))
    expect(button('Move DS-1 down')).toBeDisabled()
    expect(screen.getByText('Posts cannot be moved while you have unsaved changes.')).toBeInTheDocument()
  })

  it('is off while a request is open for the site', () => {
    renderEditor({ canReorder: true, proposal: { id: 'draft', status: 'submitted', updated_at: 'v1', items: [], idof_entry_id: null } as unknown as Proposal })
    expect(button('Move DS-1 down')).toBeDisabled()
    expect(screen.getByText('Posts cannot be moved while a request is open for this site.')).toBeInTheDocument()
  })

  // Catches: a dropped connection leaving every control locked, or the old order on screen after a move that did land.
  it('after a rejected move shows the fixed sentence, refreshes once and unlocks', async () => {
    posts.moveDetachmentPost.mockRejectedValueOnce(new Error('Failed to fetch'))
    renderEditor({ canReorder: true })
    fireEvent.click(button('Move DS-1 down'))
    expect(await screen.findByText('Move failed — check your connection and try again. It may already be moved.')).toBeInTheDocument()
    await waitFor(() => expect(nav.refresh).toHaveBeenCalledTimes(1))
    expect(button('Move DS-1 down')).toBeEnabled()
  })
})

// A saved draft that changes DS-1's hours: nothing raises the headcount, and the IDOF link is what Apply needs.
const hoursDraft = {
  id: 'draft', status: 'draft', updated_at: 'v1', idof_entry_id: null,
  items: [{
    clientKey: live[0].id, id: 'item-1', op: 'update', post_id: live[0].id, expected_updated_at: 't0', sort_order: 10,
    post_code: 'DS-1', post_name: 'DS-1', shift_filter: 'DS', command_role: null, days_active: live[0].days_active,
    post_type: 'permanent', area_id: null, area_name: null, ds_start: '08:00:00', ds_end: '20:00:00', ns_start: null, ns_end: null, note: null,
  }],
} as unknown as Proposal
const idofs = [
  { ...idofLine({ ds: 2, start: '2026-01-01' }), id: 'older' },
  { ...idofLine({ ds: 2, start: '2026-06-01' }), id: 'current' },
]
const openApply = () => fireEvent.click(button('Apply changes'))
const confirmApply = () => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Apply changes' }))

describe('ProposalEditor — Apply changes', () => {
  // Catches: an admin who may edit clients still filing a request to themselves, or a filer without that right offered an apply the server refuses.
  it('is offered instead of Submit only with the right to apply', () => {
    renderEditor({ canApply: true })
    expect(button('Apply changes')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Submit for approval' })).not.toBeInTheDocument()
    cleanup()
    renderEditor()
    expect(button('Submit for approval')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Apply changes' })).not.toBeInTheDocument()
    cleanup()
    renderEditor({ canApply: true, mode: 'supervisor' })
    expect(screen.queryByRole('button', { name: 'Apply changes' })).not.toBeInTheDocument()
  })

  // Catches: hours changed against an old IDOF because none was pre-selected, or DAR (and with it payroll) switched on without a tick.
  it('pre-selects the current IDOF and leaves DAR off unless ticked', async () => {
    actions.applyProposalChanges.mockResolvedValue({ ok: true, data: { postIds: [] } })
    renderEditor({ canApply: true, proposal: hoursDraft, idofs })
    openApply()
    expect(screen.getByRole('combobox', { name: 'IDOF for the new duty hours' })).toHaveValue('current')
    expect(screen.getByRole('checkbox', { name: DAR_TICK_TEXT })).not.toBeChecked()
    confirmApply()
    await waitFor(() => expect(actions.applyProposalChanges).toHaveBeenCalledWith(expect.objectContaining({
      proposalId: 'draft', expectedUpdatedAt: 'v1', idofEntryId: 'current', enableDar: false,
    })))
  })

  it('offers no DAR tick where DAR is already on', () => {
    renderEditor({ canApply: true, proposal: hoursDraft, idofs, darOn: true })
    openApply()
    expect(screen.queryByRole('checkbox', { name: DAR_TICK_TEXT })).not.toBeInTheDocument()
  })

  // Catches: the editor keeping the version from before the refused apply, so every later save is refused as stale.
  it('after a refusal goes on with the returned version of the draft', async () => {
    actions.applyProposalChanges.mockResolvedValue({ ok: false, error: 'Refused: example reason.', current: { proposalId: 'draft', updatedAt: 'v9' }, pending: false })
    actions.saveProposalDraft.mockResolvedValue({ ok: true, data: { proposalId: 'draft', updatedAt: 'v10' } })
    renderEditor({ canApply: true, proposal: hoursDraft, idofs })
    openApply()
    confirmApply()
    expect(await screen.findByText('Refused: example reason.')).toBeInTheDocument()
    fireEvent.click(button('Save draft'))
    await waitFor(() => expect(actions.saveProposalDraft).toHaveBeenCalledWith(expect.objectContaining({ proposalId: 'draft', expectedUpdatedAt: 'v9' })))
  })
})

describe('ProposalEditor — duty hours', () => {
  // Catches: saving the new start put the old end back over the one just typed (06:00 to 18:00 became 06:00 to 19:00, which payroll would use).
  it('keeps a new end time typed while the new start is being taken over', async () => {
    renderEditor({ proposal: hoursDraft })
    const start = screen.getAllByLabelText('Day-shift start')[0], end = screen.getAllByLabelText('Day-shift end')[0]
    fireEvent.change(start, { target: { value: '06:00' } })
    await act(async () => {
      fireEvent.blur(start)
      fireEvent.change(end, { target: { value: '18:00' } })
    })
    fireEvent.blur(end)
    expect(start).toHaveValue('06:00')
    expect(end).toHaveValue('18:00')
  })

  // DS-2 has no hours of its own; its desktop row is the first one offering to set them, and its inputs follow DS-1's.
  const setOwnHours = () => fireEvent.click(screen.getAllByRole('button', { name: 'Set own hours' })[0])
  const savedItems = async () => {
    actions.saveProposalDraft.mockResolvedValue({ ok: true, data: { proposalId: 'draft', updatedAt: 'v1' } })
    fireEvent.click(button('Save draft'))
    await waitFor(() => expect(actions.saveProposalDraft).toHaveBeenCalled())
    return actions.saveProposalDraft.mock.calls[0][0].items
  }

  // Catches: a start time typed without an end staying on screen only, so Save and Submit drop it without a word.
  it('keeps a half-filled pair in the proposal, which then cannot be sent', async () => {
    renderEditor()
    setOwnHours()
    const start = screen.getAllByLabelText('Day-shift start')[1]
    fireEvent.change(start, { target: { value: '06:00' } })
    fireEvent.blur(start)
    expect(button('Submit for approval')).toBeDisabled()
    expect(await savedItems()).toEqual([expect.objectContaining({ post_id: live[1].id, ds_start: '06:00:00', ds_end: null })])
  })

  // Catches: "Set own hours" showing the site's hours as the post's own while the post keeps none, and follows the site when it changes.
  it("sets the site's hours as the post's own as soon as it shows them", async () => {
    renderEditor({ dutyWindows: { ...dutyWindows, duty_ds_start: '07:00:00', duty_ds_end: '19:00:00' } })
    setOwnHours()
    expect(screen.getAllByLabelText('Day-shift start')[1]).toHaveValue('07:00')
    expect(await savedItems()).toEqual([expect.objectContaining({ post_id: live[1].id, ds_start: '07:00:00', ds_end: '19:00:00' })])
  })
})

describe('ProposalEditor — Use site hours', () => {
  // Catches: the button running with nothing to change (only temporary posts, or posts already on site hours), which marks the editor unsaved.
  it('is off unless a ticked post has its own hours to drop and may follow the site', () => {
    const temporary = livePost({ post_code: 'T-1', shift_filter: 'DS', display_order: 30, post_type: 'temporary', ds_start: '07:00:00', ds_end: '19:00:00' })
    renderEditor({ live: [...live, temporary] })
    const tick = (code: string) => fireEvent.click(screen.getAllByRole('checkbox', { name: `Select ${code}` })[0])
    tick('T-1')
    tick('DS-2')
    const bulk = () => within(screen.getByRole('group', { name: 'Selected posts' })).getByRole('button', { name: 'Use site hours' })
    expect(bulk()).toBeDisabled()
    tick('DS-1')
    expect(bulk()).toBeEnabled()
  })
})

describe('ProposalEditor — a submitted request', () => {
  // Catches: an admin editing rows the database then refuses to save.
  it('locks the grid for an admin too, and keeps Withdraw', () => {
    renderEditor({ canApply: true, proposal: { ...hoursDraft, status: 'submitted' } })
    expect(screen.getByText('Waiting for approval. Approve or reject it above, or withdraw it to make changes.')).toBeInTheDocument()
    for (const input of screen.getAllByDisplayValue('DS-1')) expect(input).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Save draft' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Apply changes' })).not.toBeInTheDocument()
    expect(button('Withdraw')).toBeEnabled()
  })

  // Catches: an admin who can only view Clients being told to use Approve and Reject buttons that are off for them.
  it('tells a view-only admin who can decide', () => {
    renderEditor({ canApply: false, proposal: { ...hoursDraft, status: 'submitted' } })
    expect(screen.getByText('Waiting for approval by an admin who can edit Clients. Withdraw it to make changes.')).toBeInTheDocument()
    expect(screen.queryByText(/Approve or reject it above/)).not.toBeInTheDocument()
    expect(button('Withdraw')).toBeEnabled()
  })
})

describe('ProposalEditor — posts on each day', () => {
  // Catches: the table counting only what is live, so the effect of an edit on a weekday is not seen before it is sent.
  it('counts the changes not yet saved', () => {
    renderEditor()
    const dayShift = () => within(screen.getByRole('table', { name: 'Posts on each day after these changes' }))
      .getByRole('row', { name: /^DS/ }).textContent
    expect(dayShift()).toBe('DS2222222')
    fireEvent.click(button('+ Add row'))
    expect(dayShift()).toBe('DS3333333')
  })
})

describe('ProposalEditor — deactivated posts', () => {
  const withGone = [...live, livePost({ post_code: 'DS-9', post_name: 'Back gate', shift_filter: 'DS', display_order: 30, is_active: false })]

  // Catches: no way to bring a post back, the row not appearing, or a code field the database would ignore.
  it('lists them folded, and Reactivate moves the post into the grid with its code fixed', () => {
    renderEditor({ live: withGone })
    const summary = screen.getByText('Deactivated posts (1)')
    expect(summary.closest('details')).not.toHaveAttribute('open')
    fireEvent.click(summary)
    fireEvent.click(button('Reactivate DS-9'))
    expect(screen.getByDisplayValue('DS-9')).toBeDisabled()
    expect(screen.getAllByText('Coming back').length).toBeGreaterThan(0)
    expect(screen.queryByText('Deactivated posts (1)')).not.toBeInTheDocument()
  })

  // Catches: a draft holding a change to a since-deactivated post showing that post in neither list, so the draft cannot be fixed.
  it('still lists a deactivated post the draft holds a change to, and Reactivate replaces the change', () => {
    const stale = { clientKey: 'post-DS-9', op: 'update', post_id: 'post-DS-9', expected_updated_at: 't', sort_order: 30, post_code: 'DS-9', post_name: 'Stale name', shift_filter: 'DS', command_role: null, days_active: ['monday'], post_type: 'permanent', area_id: null, area_name: null, ds_start: null, ds_end: null, ns_start: null, ns_end: null, note: null }
    renderEditor({ live: withGone, proposal: { id: 'draft', status: 'draft', updated_at: 'v1', items: [stale], idof_entry_id: null } as unknown as Proposal })
    fireEvent.click(screen.getByText('Deactivated posts (1)'))
    fireEvent.click(button('Reactivate DS-9'))
    expect(screen.getAllByText('Coming back').length).toBeGreaterThan(0)
    expect(screen.queryByText(/is deactivated/)).not.toBeInTheDocument()
  })

  // Catches: a change offered on a request that is waiting for approval, which the save would refuse.
  it('has no Reactivate button while the grid is read-only', () => {
    renderEditor({ live: withGone, proposal: { id: 'draft', status: 'submitted', updated_at: 'v1', items: [], idof_entry_id: null } as unknown as Proposal })
    expect(screen.getByText('Deactivated posts (1)')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Reactivate/ })).not.toBeInTheDocument()
  })
})
