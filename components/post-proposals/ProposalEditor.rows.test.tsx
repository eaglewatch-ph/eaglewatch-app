// components/post-proposals/ProposalEditor.rows.test.tsx — editor behaviour that
// lives in the rows themselves (the other editor tests mock the rows away).
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProposalEditor } from './ProposalEditor'
import { livePost } from '@/lib/post-proposals/test-fixtures'

const actions = vi.hoisted(() => ({
  saveProposalDraft: vi.fn(), submitProposal: vi.fn(), withdrawProposal: vi.fn(), reopenFromRejected: vi.fn(),
}))
vi.mock('@/lib/post-proposals/actions', () => actions)
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn(), push: vi.fn() }),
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

beforeEach(() => { vi.clearAllMocks() })
afterEach(cleanup)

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
