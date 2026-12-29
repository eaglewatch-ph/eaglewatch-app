// components/post-proposals/ProposalEditor.rows.test.tsx — editor behaviour that
// lives in the rows themselves (the other editor tests mock the rows away).
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProposalEditor } from './ProposalEditor'
import { livePost } from '@/lib/post-proposals/test-fixtures'
import type { Proposal } from '@/lib/post-proposals/types'
import { resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'

const actions = vi.hoisted(() => ({
  saveProposalDraft: vi.fn(), submitProposal: vi.fn(), withdrawProposal: vi.fn(), reopenFromRejected: vi.fn(),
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
vi.mock('./ReconciliationCounter', () => ({ ReconciliationCounter: () => null }))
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
