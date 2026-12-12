import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'

// reassignMisfiledGuards no longer revalidatePath. One render per click:
//  - success: the LIST's onApplied owns the refresh (x1); the dialog must not add a second.
//  - returned { ok:false }: nothing was written (gate / rate / cap, before the per-store RPC loop) -> x0 (x1 safe only when a
//    connection-lost recovery was owed: noteServerReached() answered true).
//  - ok:true whose skipped[] carries BULK_APPLY_FAILED_MESSAGE (a failed per-store RPC group, the shape the server really returns):
//    partial successes stay shown, ONE breadcrumb, onApplied x1 with the result; the dialog runs no refresh (the PARENT's onApplied runs the
//    one safe refresh, see MisfiledReassignList.unmount-refresh.test.tsx).
//  - rejection: verifyReassignMoves can throw AFTER the atomic RPC committed -> the parent repaints x1 (onRefused; the parent's onApplied
//    never runs on this path), with the PR B message.
const { bulk, refresh, breadcrumb, safeRefresh, noteReached } = vi.hoisted(() => ({
  safeRefresh: vi.fn(),
  noteReached: vi.fn(() => false),
  bulk: vi.fn(),
  refresh: vi.fn(),
  breadcrumb: vi.fn(),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
// h34: the recovery refresh is the PARENT's useSafeRefresh, handed in as onRefused (the dialog unmounts on Done / Cancel); `safeRefresh` stands for it.
vi.mock('@/lib/ui/safe-refresh', () => ({ noteServerReached: noteReached }))
vi.mock('../actions', () => ({ reassignMisfiledGuards: bulk }))

import ReassignMisfiledDialog from '../ReassignMisfiledDialog'
import { BULK_APPLY_FAILED_MESSAGE } from '@/lib/employees/bulk-movements'

const MSG = 'Reassign failed — check your connection and try again. Some guards may already be reassigned.'
const applyBtn = () => screen.getByRole('button', { name: 'Reassign 2' })

beforeEach(() => {
  vi.clearAllMocks()
  noteReached.mockReturnValue(false)
})

function renderDialog() {
  const onApplied = vi.fn()
  render(<ReassignMisfiledDialog open guardIds={['g1', 'g2']} onApplied={onApplied} onRefused={safeRefresh} onCancel={vi.fn()} />)
  return onApplied
}
async function pickAndApply() {
  const btn = await screen.findByRole('button', { name: 'Reassign 2' })
  await waitFor(() => expect(btn).toBeEnabled())
  fireEvent.click(btn)
}

describe('ReassignMisfiledDialog — one render per click', () => {
  it('success: onApplied x1, the dialog itself never refreshes', async () => {
    const r = { ok: true as const, applied: 2 }
    bulk.mockResolvedValue(r)
    const onApplied = renderDialog()
    await pickAndApply()
    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1))
    expect(bulk).toHaveBeenCalledWith({ guardIds: ['g1', 'g2'], reason: null })
    expect(onApplied).toHaveBeenCalledWith(r)
    expect(await screen.findByText('Reassignment done')).toBeTruthy()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('returned { ok:false } (gate/rate/cap, before the RPC loop): error shown, refresh x0, onApplied x0', async () => {
    bulk.mockResolvedValue({ ok: false, error: 'Too many guards in one batch' })
    const onApplied = renderDialog()
    await pickAndApply()
    expect(await screen.findByText('Too many guards in one batch')).toBeTruthy()
    await waitFor(() => expect(applyBtn()).toBeEnabled())
    expect(refresh).not.toHaveBeenCalled()
    expect(onApplied).not.toHaveBeenCalled()
  })

  it('a returned ok whose skipped[] has a failed RPC group (the real shape): partial success kept, breadcrumb x1, onApplied x1, no dialog refresh, bare refresh x0', async () => {
    const r = {
      ok: true as const, applied: 1,
      skipped: [{ id: 'g2', reason: BULK_APPLY_FAILED_MESSAGE }],
      undo: { token: 'tok', label: 'Undo reassign of 1 guard' },
    }
    bulk.mockResolvedValue(r)
    const onApplied = renderDialog()
    await pickAndApply()
    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1))
    expect(onApplied).toHaveBeenCalledWith(r)
    expect(await screen.findByText('Reassignment done')).toBeTruthy()
    expect(screen.getByText(new RegExp(BULK_APPLY_FAILED_MESSAGE.slice(0, 20)))).toBeTruthy()
    expect(breadcrumb).toHaveBeenCalledTimes(1)
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'anomalies-misfiled:reassign')
    expect(safeRefresh).not.toHaveBeenCalled() // the parent's onApplied owns it
    expect(refresh).not.toHaveBeenCalled()
  })

  it('every group failed (applied 0, all skipped with the fixed text): still breadcrumb x1, onApplied x1, no dialog refresh', async () => {
    bulk.mockResolvedValue({
      ok: true as const, applied: 0,
      skipped: [{ id: 'g1', reason: BULK_APPLY_FAILED_MESSAGE }, { id: 'g2', reason: BULK_APPLY_FAILED_MESSAGE }],
    })
    const onApplied = renderDialog()
    await pickAndApply()
    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1))
    expect(breadcrumb).toHaveBeenCalledTimes(1)
    expect(safeRefresh).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a returned ok with only ordinary skips: no breadcrumb, no safe refresh, onApplied called with the result alone (the parent refreshes)', async () => {
    const r = { ok: true as const, applied: 1, skipped: [{ id: 'g2', reason: 'No longer filing at the wrong store' }] }
    bulk.mockResolvedValue(r)
    const onApplied = renderDialog()
    await pickAndApply()
    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1))
    expect(onApplied).toHaveBeenCalledWith(r)
    expect(breadcrumb).not.toHaveBeenCalled()
    expect(safeRefresh).not.toHaveBeenCalled()
  })

  it('h34 contract: every returned result acknowledges the server (noteServerReached x1); a rejection does not', async () => {
    bulk.mockResolvedValue({ ok: true as const, applied: 2 })
    renderDialog()
    await pickAndApply()
    await waitFor(() => expect(noteReached).toHaveBeenCalledTimes(1))
    cleanup(); vi.clearAllMocks()
    bulk.mockRejectedValue(new Error('boom'))
    renderDialog()
    await pickAndApply()
    expect(await screen.findByText(MSG)).toBeTruthy()
    expect(noteReached).not.toHaveBeenCalled()
  })

  it('returned { ok:false } while a recovery refresh was owed: the owed refresh runs once (safe), no breadcrumb', async () => {
    noteReached.mockReturnValue(true)
    bulk.mockResolvedValue({ ok: false, error: 'Too many guards in one batch' })
    const onApplied = renderDialog()
    await pickAndApply()
    expect(await screen.findByText('Too many guards in one batch')).toBeTruthy()
    expect(noteReached).toHaveBeenCalledTimes(1)
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(breadcrumb).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(onApplied).not.toHaveBeenCalled()
  })

  it('rejects after some groups committed: PR B message (no raw text), breadcrumb, refresh x1, onApplied x0, control re-enabled', async () => {
    bulk.mockRejectedValue(new Error('verify chunk exploded'))
    const onApplied = renderDialog()
    await pickAndApply()
    expect(await screen.findByText(MSG)).toBeTruthy()
    expect(screen.queryByText(/verify chunk exploded/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'anomalies-misfiled:reassign')
    await waitFor(() => expect(applyBtn()).toBeEnabled())
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
    expect(onApplied).not.toHaveBeenCalled()
  })

})
