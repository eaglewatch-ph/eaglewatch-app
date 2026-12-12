import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

// bulkReassignClosedStoreGuards no longer revalidatePath. One render per click:
//  - success: the LIST's onApplied owns the refresh (x1); the dialog must not add a second.
//  - returned { ok:false }: nothing was written (gate / validation / atomic RPC failed) -> x0.
//  - rejection: verifyReassignMoves can throw AFTER the atomic RPC committed -> the DIALOG
//    repaints x1 itself (the parent's onApplied never runs on this path), with the PR B message.
const { bulk, coverage, refresh, breadcrumb, safeRefresh, noteReached } = vi.hoisted(() => ({
  safeRefresh: vi.fn(),
  noteReached: vi.fn(() => false),
  bulk: vi.fn(),
  coverage: vi.fn(),
  refresh: vi.fn(),
  breadcrumb: vi.fn(),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
// h34: the recovery refresh is the PARENT's useSafeRefresh, handed in as onRefused (the dialog unmounts on Done / Cancel); `safeRefresh` stands for it.
vi.mock('@/lib/ui/safe-refresh', () => ({ noteServerReached: noteReached }))
vi.mock('../actions', () => ({ bulkReassignClosedStoreGuards: bulk, getReassignTargetCoverage: coverage }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: ({ onChange }: { onChange: (d: { id: string; name: string } | null) => void }) => (
    <button type="button" onClick={() => onChange({ id: 'det-1', name: 'Site A' })}>pick-detachment</button>
  ),
}))

import ReassignClosedStoreDialog from '../ReassignClosedStoreDialog'
import { BULK_APPLY_FAILED_MESSAGE } from '@/lib/employees/bulk-movements'

const MSG = 'Reassign failed — check your connection and try again. Some guards may already be reassigned.'
const applyBtn = () => screen.getByRole('button', { name: /Reassign to Site A/ })

beforeEach(() => {
  vi.clearAllMocks()
  noteReached.mockReturnValue(false)
  coverage.mockResolvedValue({ authorized: 3, onDuty: 1, pooledWith: null })
})

function renderDialog() {
  const onApplied = vi.fn()
  render(<ReassignClosedStoreDialog open guardIds={['g1', 'g2']} onApplied={onApplied} onRefused={safeRefresh} onCancel={vi.fn()} />)
  return onApplied
}
async function pickAndApply() {
  fireEvent.click(screen.getByText('pick-detachment'))
  const btn = await screen.findByRole('button', { name: /Reassign to Site A/ })
  await waitFor(() => expect(btn).toBeEnabled())
  fireEvent.click(btn)
}

describe('ReassignClosedStoreDialog — one render per click', () => {
  it('success: onApplied x1, the dialog itself never refreshes', async () => {
    const r = { ok: true as const, applied: 2 }
    bulk.mockResolvedValue(r)
    const onApplied = renderDialog()
    await pickAndApply()
    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1))
    expect(bulk).toHaveBeenCalledWith(expect.objectContaining({ guardIds: ['g1', 'g2'], detachmentId: 'det-1', reason: null }))
    expect(onApplied).toHaveBeenCalledWith(r)
    expect(await screen.findByText('Reassignment done')).toBeTruthy()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('returned { ok:false } (nothing written): error shown, refresh x0, onApplied x0', async () => {
    bulk.mockResolvedValue({ ok: false, error: 'Target detachment is not active' })
    const onApplied = renderDialog()
    await pickAndApply()
    expect(await screen.findByText('Target detachment is not active')).toBeTruthy()
    await waitFor(() => expect(applyBtn()).toBeEnabled())
    expect(refresh).not.toHaveBeenCalled()
    expect(onApplied).not.toHaveBeenCalled()
  })

  it('returned the fixed RPC-failure text: shown as is, breadcrumb x1, ONE safe refresh, bare refresh x0, onApplied x0', async () => {
    bulk.mockResolvedValue({ ok: false, error: BULK_APPLY_FAILED_MESSAGE })
    const onApplied = renderDialog()
    await pickAndApply()
    expect(await screen.findByText(BULK_APPLY_FAILED_MESSAGE)).toBeTruthy()
    expect(breadcrumb).toHaveBeenCalledTimes(1)
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'anomalies-closed-store:reassign')
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
    expect(onApplied).not.toHaveBeenCalled()
  })

  // h34 contract (lib/ui/safe-refresh.ts): after the action RETURNS any result call noteServerReached() (a successful retry clears the
  // connection-lost toast and disarms the online retry); a returned error that finds a recovery refresh owed runs it (one safe refresh).
  it('success: noteServerReached x1 (before onApplied, which owns the repaint), no safe refresh', async () => {
    bulk.mockResolvedValue({ ok: true as const, applied: 2 })
    const onApplied = renderDialog()
    await pickAndApply()
    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1))
    expect(noteReached).toHaveBeenCalledTimes(1)
    expect(noteReached.mock.invocationCallOrder[0]).toBeLessThan(onApplied.mock.invocationCallOrder[0])
    expect(safeRefresh).not.toHaveBeenCalled()
  })

  it('returned { ok:false } nothing owed: noteServerReached x1, no refresh', async () => {
    bulk.mockResolvedValue({ ok: false, error: 'Target detachment is not active' })
    renderDialog()
    await pickAndApply()
    expect(await screen.findByText('Target detachment is not active')).toBeTruthy()
    expect(noteReached).toHaveBeenCalledTimes(1)
    expect(safeRefresh).not.toHaveBeenCalled()
  })

  it('returned { ok:false } while a recovery refresh was owed: the owed refresh runs once (safe), no breadcrumb', async () => {
    noteReached.mockReturnValue(true)
    bulk.mockResolvedValue({ ok: false, error: 'Target detachment is not active' })
    renderDialog()
    await pickAndApply()
    expect(await screen.findByText('Target detachment is not active')).toBeTruthy()
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(breadcrumb).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('the fixed RPC-failure text while a refresh is also owed: still ONE safe refresh', async () => {
    noteReached.mockReturnValue(true)
    bulk.mockResolvedValue({ ok: false, error: BULK_APPLY_FAILED_MESSAGE })
    renderDialog()
    await pickAndApply()
    expect(await screen.findByText(BULK_APPLY_FAILED_MESSAGE)).toBeTruthy()
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(breadcrumb).toHaveBeenCalledTimes(1)
  })

  it('a rejection is not an answer: noteServerReached x0', async () => {
    bulk.mockRejectedValue(new Error('verify chunk exploded'))
    renderDialog()
    await pickAndApply()
    expect(await screen.findByText(MSG)).toBeTruthy()
    expect(noteReached).not.toHaveBeenCalled()
  })

  it('rejects: PR B message (no raw text), breadcrumb, refresh x1, onApplied x0, control re-enabled', async () => {
    bulk.mockRejectedValue(new Error('verify chunk exploded'))
    const onApplied = renderDialog()
    await pickAndApply()
    expect(await screen.findByText(MSG)).toBeTruthy()
    expect(screen.queryByText(/verify chunk exploded/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'anomalies-closed-store:reassign')
    await waitFor(() => expect(applyBtn()).toBeEnabled())
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
    expect(onApplied).not.toHaveBeenCalled()
  })

  it('keeps the cancelled-guarded coverage rejection handler: a failed coverage fetch degrades to the no-IDOF note', async () => {
    coverage.mockRejectedValue(new Error('coverage down'))
    renderDialog()
    fireEvent.click(screen.getByText('pick-detachment'))
    expect(await screen.findByText('No IDOF set for this site — coverage not tracked.')).toBeTruthy()
    expect(refresh).not.toHaveBeenCalled()
  })

  it("says the projection is for the pool when the target is a sub-detachment", async () => {
    coverage.mockResolvedValue({ authorized: 3, onDuty: 1, pooledWith: "Main" })
    renderDialog()
    fireEvent.click(screen.getByText("pick-detachment"))
    expect(await screen.findByText(/Pooled with Main — After reassign/)).toBeTruthy()
  })

  it("does not mention a pool when the target is not pooled", async () => {
    renderDialog()
    fireEvent.click(screen.getByText("pick-detachment"))
    expect(await screen.findByText(/After reassign/)).toBeTruthy()
    expect(screen.queryByText(/Pooled with/)).toBeNull()
  })
})
