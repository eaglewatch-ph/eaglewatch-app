// @vitest-environment jsdom
// The queue defined bulk Approve but never passed `bulkMode` to the shell, so no
// admin could ever tick a row or reach the bulk bar (same bug SA payroll had).
// Renders the REAL shell and pins the entry point: a "Select" toggle that turns
// on row checkboxes — "Awaiting approval" only; Drafts / Approved / Rejected are
// non-selectable — and reveals the bulk bar once a row is ticked.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, cleanup, fireEvent, screen, within, waitFor } from '@testing-library/react'

const { safeRefresh, noteReached, bulkApprove } = vi.hoisted(() => ({
  safeRefresh: vi.fn(),
  noteReached: vi.fn(() => false),
  bulkApprove: vi.fn(async (_requests: { id: string; expectedUpdatedAt: string }[]) => ({ ok: true, data: { results: [] as Array<{ id: string; ok: boolean; error?: string }> } })),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/admin/clients/idof/post-proposals',
  useSearchParams: () => new URLSearchParams(),
}))
// The recovery refresh is useSafeRefresh's (probe first), never a bare router.refresh().
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => safeRefresh, noteServerReached: noteReached }))
vi.mock('@/lib/post-proposals/actions', () => ({
  approveProposal: vi.fn(),
  rejectProposal: vi.fn(),
  bulkApproveProposals: bulkApprove,
}))
vi.mock('../actions', () => ({ getReviewContext: vi.fn() }))
vi.mock('@/components/post-proposals/ReviewPanel', () => ({ ReviewPanel: () => null }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock('@/components/ui/BackToTop', () => ({ BackToTop: () => null }))
vi.mock('@/components/admin/queue-page/FilterBar', () => ({ default: () => null }))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({
  useDisplayPrefs: () => ({ tableDensity: 'comfortable' }),
}))

import ProposalQueueClient from '../ProposalQueueClient'
import { PROPOSAL_STATUS_TAXONOMY, type ProposalQueueRow } from '../proposal-queue-config'

function row(id: string, status: ProposalQueueRow['status'], site: string): ProposalQueueRow {
  return {
    id, status, detachmentId: `det-${id}`, detachmentName: site, clientName: 'Client Co',
    filerName: 'Sam Supervisor', submittedAt: '2026-10-01T00:00:00Z', createdAt: '2026-10-01T00:00:00Z', updatedAt: `v-${id}`,
    summary: '1 change', gateKey: status === 'submitted' ? 'ready' : null, darOn: false, itemCount: 1,
  }
}

const ROWS: Record<string, ProposalQueueRow[]> = {
  submitted: [row('sub-1', 'submitted', 'Site Submitted One'), row('sub-2', 'submitted', 'Site Submitted Two')],
  draft: [row('dra-1', 'draft', 'Site Draft')],
  approved: [row('app-1', 'approved', 'Site Approved')],
  rejected: [row('rej-1', 'rejected', 'Site Rejected')],
}

function mount(canEdit = true) {
  return render(
    <ProposalQueueClient
      sections={PROPOSAL_STATUS_TAXONOMY.map((taxonomy) => ({
        taxonomy,
        rows: ROWS[taxonomy.id] ?? [],
        totalRows: (ROWS[taxonomy.id] ?? []).length,
        page: 1,
        perPage: 25,
      }))}
      canEdit={canEdit}
      initialGate={null}
      initialDetachment={null}
    />,
  )
}

afterEach(cleanup)
beforeEach(() => {
  cleanup()
  safeRefresh.mockClear()
  noteReached.mockReset().mockReturnValue(false)
  bulkApprove.mockClear()
  // jsdom has no matchMedia; the shell reads it for the desktop/card view switch.
  window.matchMedia = ((q: string) => ({
    matches: false, media: q, onchange: null,
    addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
})

describe('ProposalQueueClient: Select mode', () => {
  // One synchronous test that mounts the full queue shell, toggles select mode and ticks a
  // row — pure CPU (~0.4-0.5s CPU alone, 7.8s in the load-55 full run of 2026-10-08).
  // Scoping the toggle queries trimmed it but the mount and re-renders are the bulk; 30s
  // matches the same-shape SaPayroll select-mode test so load alone can't fail it.
  it('edit viewer: Select toggle turns on Awaiting-approval checkboxes only and the bulk bar appears on selection', { timeout: 30_000 }, () => {
    mount()
    const toggle = screen.getByRole('button', { name: 'Select' })
    // Query the toggle's own toolbar after each click, not the whole document: a whole-document
    // getByRole recomputes visibility + accessible name for every button in the table on each
    // call, and that is what pushed this test past its timeout on a loaded machine.
    const toolbar = toggle.parentElement as HTMLElement
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)

    fireEvent.click(toggle)

    const done = within(toolbar).getByRole('button', { name: 'Done selecting' })
    expect(done.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getAllByRole('checkbox').length).toBeGreaterThanOrEqual(2)
    // Drafts render open and carry no checkbox. (Approved / Rejected render
    // collapsed — no rows at all — so the taxonomy flag is asserted directly.)
    const draftRow = screen.getAllByText('Site Draft')[0].closest('tr')
    expect(draftRow).not.toBeNull()
    expect(within(draftRow as HTMLElement).queryAllByRole('checkbox')).toHaveLength(0)
    expect(
      Object.fromEntries(PROPOSAL_STATUS_TAXONOMY.map((t) => [t.id, t.selectable !== false])),
    ).toEqual({ submitted: true, draft: false, approved: false, rejected: false })

    const submittedRow = screen.getAllByText('Site Submitted One')[0].closest('tr') as HTMLElement
    const box = within(submittedRow).getByRole('checkbox')

    expect(screen.queryByText('1 selected')).toBeNull()
    fireEvent.click(box)
    const bar = screen.getByText('1 selected').closest('div') as HTMLElement
    expect(within(bar).getByRole('button', { name: 'Approve' })).toBeTruthy()

    // Leaving select mode hides the checkboxes and the bar again.
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Done selecting' }))
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
    expect(screen.queryByText('1 selected')).toBeNull()
    expect(within(toolbar).getByRole('button', { name: 'Select' })).toBeTruthy()
  })
  it('Done selecting drops the ticks: Select again shows nothing ticked and no bulk bar', () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    const submittedRow = screen.getAllByText('Site Submitted One')[0].closest('tr') as HTMLElement
    fireEvent.click(within(submittedRow).getByRole('checkbox'))
    expect(screen.getByText('1 selected')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Done selecting' }))
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))

    expect(screen.queryByText('1 selected')).toBeNull()
    const again = screen.getAllByText('Site Submitted One')[0].closest('tr') as HTMLElement
    expect((within(again).getByRole('checkbox') as HTMLInputElement).checked).toBe(false)
  })
  it('view-only viewer: no Select toggle and no checkboxes', () => {
    mount(false)
    expect(screen.queryByRole('button', { name: 'Select' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Done selecting' })).toBeNull()
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
  })
})

// An all-skipped batch (another reviewer approved the row first) revalidates nothing server-side, so
// the page itself must refresh or the stale row stays selectable under Awaiting approval.
describe('ProposalQueueClient: bulk Approve refresh', () => {
  async function approveFirstRow() {
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    const submittedRow = screen.getAllByText('Site Submitted One')[0].closest('tr') as HTMLElement
    fireEvent.click(within(submittedRow).getByRole('checkbox'))
    const bar = screen.getByText('1 selected').closest('div') as HTMLElement
    fireEvent.click(within(bar).getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(bulkApprove).toHaveBeenCalledTimes(1))
    // Catches: the bulk bar approving whatever revision is stored by now instead of the one the row showed.
    expect(bulkApprove).toHaveBeenCalledWith([{ id: 'sub-1', expectedUpdatedAt: 'v-sub-1' }])
  }
  it('applied 0 (every row skipped) refreshes once even when no earlier call owes a refresh', { timeout: 30_000 }, async () => {
    bulkApprove.mockResolvedValueOnce({ ok: true, data: { results: [{ id: 'sub-1', ok: false, error: 'Already approved.' }] } })
    await approveFirstRow()
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
  })
  it('applied >= 1 does not refresh again (approveProposal already revalidated)', { timeout: 30_000 }, async () => {
    bulkApprove.mockResolvedValueOnce({ ok: true, data: { results: [{ id: 'sub-1', ok: true }] } })
    await approveFirstRow()
    await waitFor(() => expect(noteReached).toHaveBeenCalledTimes(1))
    expect(safeRefresh).not.toHaveBeenCalled()
  })
})
