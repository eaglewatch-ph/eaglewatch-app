import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { clickWhenEnabled, confirmBtn, deferred, dialog, dialogBtn, nextRedirect } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const addBreadcrumbLazy = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => addBreadcrumbLazy(...a) }))
const softDeleteGuardSoundoffs = vi.fn()
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({
  softDeleteGuardSoundoffs: (...a: unknown[]) => softDeleteGuardSoundoffs(...a),
}))
const push = vi.fn()
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ push, refresh }) }))

import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import GuardSoundoffBulkProvider, { SessionSelectCheckbox } from '../GuardSoundoffBulk'

// k1 = a Start+End pair (2 sound-offs), k2 = an open Start (1), k3 = a session with no ids at all.
const KEYS = ['k1', 'k2', 'k3']
const IDS_BY_KEY = { k1: ['a-start', 'a-end'], k2: ['b-start'], k3: [] as string[] }

const renderIt = () => render(
  <GuardSoundoffBulkProvider enabled orderedKeys={KEYS} idsByKey={IDS_BY_KEY}>
    {KEYS.map((k) => (
      <div key={k} data-testid={`row-${k}`}><SessionSelectCheckbox sessionKey={k} canEdit /></div>
    ))}
  </GuardSoundoffBulkProvider>,
)
const tick = (key: string) => fireEvent.click(within(screen.getByTestId(`row-${key}`)).getByLabelText('Select sound-off'))
const deleteTrigger = () => screen.getByRole('button', { name: /^(Delete|Deleting…)$/ })
const openBulk = (...keys: string[]) => {
  renderIt()
  keys.forEach(tick)
  fireEvent.click(deleteTrigger())
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing()
  softDeleteGuardSoundoffs.mockResolvedValue({ ok: true, count: 3, skipped: 0 })
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); resetSafeRefresh() })

describe('GuardSoundoffBulk bulk delete confirmation', () => {
  it('opens an in-app alertdialog (two counts, Trash copy), never window.confirm, and does nothing yet', async () => {
    openBulk('k1', 'k2')
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Delete 2 sessions (3 sound-offs)?')
    expect(dlg).toHaveTextContent('They move to Trash — a super-admin can restore them.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(softDeleteGuardSoundoffs).not.toHaveBeenCalled()
  })

  it('keeps the two counts apart: one session of two sound-offs, and one session of one', async () => {
    openBulk('k1')
    expect(await dialog()).toHaveTextContent('Delete 1 session (2 sound-offs)?')
    cleanup()
    openBulk('k2')
    expect(await dialog()).toHaveTextContent('Delete 1 session (1 sound-off)?')
  })

  it('a selection that resolves to no sound-offs opens no dialog and runs nothing', async () => {
    openBulk('k3')
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(softDeleteGuardSoundoffs).not.toHaveBeenCalled()
    expect(window.confirm).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing and keeps the selection', async () => {
    openBulk('k1', 'k2')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(softDeleteGuardSoundoffs).not.toHaveBeenCalled()
    expect(screen.getByText('2 selected')).toBeInTheDocument()
  })

  it('Confirm sends exactly the ids counted in the title, once, clears the selection and toasts with View Trash', async () => {
    openBulk('k1', 'k2', 'k3')
    expect(await dialog()).toHaveTextContent('Delete 3 sessions (3 sound-offs)?')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    expect(softDeleteGuardSoundoffs).toHaveBeenCalledTimes(1)
    expect(softDeleteGuardSoundoffs.mock.calls[0][0]).toEqual(['a-start', 'a-end', 'b-start'])
    const [msg, opts] = toast.success.mock.calls[0]
    expect(msg).toBe('3 sound-offs moved to Trash.')
    expect(opts.action.label).toBe('View Trash')
    opts.action.onClick()
    expect(push).toHaveBeenCalledWith('/dashboard/admin/reports-trash?tab=guard_soundoff')
    await waitFor(() => expect(screen.queryByText('3 selected')).toBeNull())
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    // softDeleteOwned revalidates /dashboard/reports/guard/soundoff itself — no second render
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('uses the singular for one sound-off moved', async () => {
    softDeleteGuardSoundoffs.mockResolvedValueOnce({ ok: true, count: 1, skipped: 0 })
    openBulk('k2')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    expect(toast.success.mock.calls[0][0]).toBe('1 sound-off moved to Trash.')
  })

  it('keeps the "(N skipped — no permission)" text on a partial result', async () => {
    softDeleteGuardSoundoffs.mockResolvedValueOnce({ ok: true, count: 1, skipped: 2 })
    openBulk('k1', 'k2')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    expect(toast.success.mock.calls[0][0]).toBe('1 sound-off moved to Trash (2 skipped — no permission).')
  })

  it('spells out the per-reason skips (zero parts omitted) when the action returns the breakdown', async () => {
    softDeleteGuardSoundoffs.mockResolvedValueOnce({ ok: true, count: 1, skipped: 3, skippedBy: { noRight: 0, otherSite: 1, locked: 2, notServed: 0, unknown: 0 } })
    openBulk('k1', 'k2')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    expect(toast.success.mock.calls[0][0]).toBe('1 sound-off moved to Trash (3 skipped — period closed: 2, other site: 1).')
  })

  it('names the rows the time budget left unprocessed, and the new gone / busy skips (the admin must know to run Trash again)', async () => {
    softDeleteGuardSoundoffs.mockResolvedValueOnce({ ok: true, count: 1, skipped: 2, skippedBy: { noRight: 0, otherSite: 0, locked: 0, notServed: 0, unknown: 0, gone: 1, busy: 1 }, notProcessed: 5 })
    openBulk('k1', 'k2')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    expect(toast.success.mock.calls[0][0]).toBe('1 sound-off moved to Trash (2 skipped — busy, try again: 1, already in Trash: 1). 5 not processed — run Trash again on them.')
  })

  it('a rejected call with the server unreachable (h34): the fixed sentence shows, no router.refresh, the connection toast shows', async () => {
    ping.setReachable(false)
    softDeleteGuardSoundoffs.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openBulk('k1', 'k2')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a no-op (count 0) says nothing moved, with no success toast and no View Trash, and refreshes', async () => {
    softDeleteGuardSoundoffs.mockResolvedValueOnce({ ok: true, count: 0, skipped: 3 })
    openBulk('k1', 'k2')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.info).toHaveBeenCalledTimes(1))
    expect(toast.info.mock.calls[0][0]).toBe('Nothing moved to Trash (3 skipped — no permission)')
    expect(toast.info.mock.calls[0][1]).toBeUndefined()
    expect(toast.success).not.toHaveBeenCalled()
    // softDeleteOwned returns early without revalidating when nothing was allowed
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a no-op with nothing skipped says exactly "Nothing moved to Trash"', async () => {
    softDeleteGuardSoundoffs.mockResolvedValueOnce({ ok: true, count: 0, skipped: 0 })
    openBulk('k2')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('Nothing moved to Trash'))
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('stays pending on a slow server: buttons disabled, no second call', async () => {
    const slow = deferred<unknown>()
    softDeleteGuardSoundoffs.mockReturnValueOnce(slow.promise)
    openBulk('k1', 'k2')
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(softDeleteGuardSoundoffs).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    slow.resolve({ ok: true, count: 3, skipped: 0 })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('3 sound-offs moved to Trash.', expect.anything()))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a returned { ok: false } toasts the error, closes, keeps the selection, and a retry works', async () => {
    softDeleteGuardSoundoffs.mockResolvedValueOnce({ ok: false, error: 'Too many selected (max 200).' })
    openBulk('k1', 'k2')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Too many selected (max 200).'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    await clickWhenEnabled(deleteTrigger)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('3 sound-offs moved to Trash.', expect.anything()))
    expect(softDeleteGuardSoundoffs).toHaveBeenCalledTimes(2)
  })

  it('a rejected call shows the fixed sentence (never the caught text), records the breadcrumb, refreshes once, closes, keeps the selection, and a retry works', async () => {
    softDeleteGuardSoundoffs.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openBulk('k1', 'k2')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
    expect(toast.error).not.toHaveBeenCalledWith('Failed to find Server Action')
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'guard-soundoff:bulk-delete')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    await clickWhenEnabled(deleteTrigger)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('3 sound-offs moved to Trash.', expect.anything()))
  })

  it('a rejection with no message gets the same fixed sentence', async () => {
    softDeleteGuardSoundoffs.mockRejectedValueOnce('boom')
    openBulk('k2')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no toast, selection kept', async () => {
    softDeleteGuardSoundoffs.mockRejectedValueOnce(nextRedirect())
    openBulk('k1', 'k2')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(softDeleteGuardSoundoffs).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.info).not.toHaveBeenCalled()
    expect(screen.getByText('2 selected')).toBeInTheDocument()
  })
})
