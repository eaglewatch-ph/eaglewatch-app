import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const addBreadcrumbLazy = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => addBreadcrumbLazy(...a) }))
const softDeleteSoundoffs = vi.fn()
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({
  softDeleteSoundoffs: (...a: unknown[]) => softDeleteSoundoffs(...a),
}))
const push = vi.fn()
const refresh = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, refresh }),
  usePathname: () => '/dashboard/reports/securityassistant/soundoff',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('../SoundoffNewItemsBanner', () => ({ SoundoffNewItemsBanner: () => null }))
vi.mock('@/components/admin/queue-page/PullToRefresh', () => ({ default: ({ children }: { children: React.ReactNode }) => <>{children}</> }))

import SoundoffDashboard, { type SoundoffEntry } from '../SoundoffDashboard'

const entry = (id: string, name: string): SoundoffEntry => ({
  id, sa_id: `sa-${id}`, shift: 'DS', submitted_at: '2026-10-05T01:00:00Z', submitted_by: 'me', status: null,
  sa: { full_name: name, area: 'NCR' },
})
const DAY = [entry('s1', 'Ann'), entry('s2', 'Bea'), entry('s3', 'Cy')]

const renderIt = () => render(
  <SoundoffDashboard
    pairedRows={[]} dayRows={DAY} saOptions={[]} missingSAs={[]} isAdmin currentUserId="me"
    today="2026-10-06" nowMs={Date.parse('2026-10-06T04:00:00Z')}
  />,
)
// Each day-off row renders a mobile and a desktop checkbox; either one drives the same selection.
const tick = (name: string) => fireEvent.click(screen.getAllByLabelText(`Select day-off sound-off for ${name}`)[0])
const openBulk = (...names: string[]) => {
  renderIt()
  names.forEach(tick)
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
}

const deleteTrigger = () => screen.getByRole('button', { name: 'Delete' })

beforeEach(() => {
  stubPing()
  softDeleteSoundoffs.mockResolvedValue({ ok: true, count: 2, skipped: 0 })
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks() })

describe('SoundoffDashboard bulk delete confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    openBulk('Ann', 'Bea')
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Delete 2 sound-offs?')
    expect(dlg).toHaveTextContent('They move to Trash — a super-admin can restore them.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(softDeleteSoundoffs).not.toHaveBeenCalled()
  })

  it('uses the singular for one sound-off', async () => {
    openBulk('Ann')
    expect(await dialog()).toHaveTextContent('Delete 1 sound-off?')
  })

  it('Cancel runs nothing and keeps the selection', async () => {
    openBulk('Ann', 'Bea')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(softDeleteSoundoffs).not.toHaveBeenCalled()
    expect(screen.getByText('2 selected')).toBeInTheDocument()
  })

  it('Confirm sends exactly the ids counted in the title, once, clears the selection and toasts with View Trash', async () => {
    openBulk('Ann', 'Bea')
    expect(await dialog()).toHaveTextContent('Delete 2 sound-offs?')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    expect(softDeleteSoundoffs).toHaveBeenCalledTimes(1)
    expect(softDeleteSoundoffs.mock.calls[0][0].sort()).toEqual(['s1', 's2'])
    const [msg, opts] = toast.success.mock.calls[0]
    expect(msg).toBe('2 moved to Trash.')
    expect(opts.action.label).toBe('View Trash')
    opts.action.onClick()
    expect(push).toHaveBeenCalledWith('/dashboard/admin/reports-trash?tab=soundoff')
    await waitFor(() => expect(screen.queryByText('2 selected')).toBeNull())
    // the action revalidates the page itself — no second render via router.refresh()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('keeps the "(N skipped — not yours)" text on a partial result', async () => {
    softDeleteSoundoffs.mockResolvedValueOnce({ ok: true, count: 2, skipped: 1 })
    openBulk('Ann', 'Bea', 'Cy')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    expect(toast.success.mock.calls[0][0]).toBe('2 moved to Trash (1 skipped — not yours).')
  })

  it('a no-op (count 0) says nothing moved, with no success toast and no View Trash', async () => {
    softDeleteSoundoffs.mockResolvedValueOnce({ ok: true, count: 0, skipped: 2 })
    openBulk('Ann', 'Bea')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.info).toHaveBeenCalledTimes(1))
    expect(toast.info.mock.calls[0][0]).toBe('Nothing moved to Trash (2 skipped — not yours)')
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.info.mock.calls[0][1]).toBeUndefined()
    // softDeleteOwned returns early without revalidating when nothing was allowed, so the page refreshes itself
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a no-op with nothing skipped says exactly "Nothing moved to Trash"', async () => {
    softDeleteSoundoffs.mockResolvedValueOnce({ ok: true, count: 0, skipped: 0 })
    openBulk('Ann')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('Nothing moved to Trash'))
    expect(toast.success).not.toHaveBeenCalled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('stays pending on a slow server: buttons disabled, no second call', async () => {
    const slow = deferred<unknown>()
    softDeleteSoundoffs.mockReturnValue(slow.promise)
    openBulk('Ann', 'Bea')
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(softDeleteSoundoffs).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    slow.resolve({ ok: true, count: 2, skipped: 0 })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('2 moved to Trash.', expect.anything()))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a returned { ok: false } toasts the error, closes, keeps the selection, and a retry works', async () => {
    softDeleteSoundoffs.mockResolvedValueOnce({ ok: false, error: 'Submitted payroll period', code: 'payroll_submitted' })
    openBulk('Ann', 'Bea')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Submitted payroll period'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    await clickWhenEnabled(deleteTrigger)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('2 moved to Trash.', expect.anything()))
    expect(softDeleteSoundoffs).toHaveBeenCalledTimes(2)
  })

  it('a refused Trash (settled period) is also shown INLINE as a role=alert, dismissible, never only a toast (FU-2)', async () => {
    softDeleteSoundoffs.mockResolvedValueOnce({ ok: false, error: 'Period 0926 is already submitted — send it back first.', code: 'payroll_submitted', periods: ['0926'] })
    openBulk('Ann')
    fireEvent.click(await dialogBtn('Delete'))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Not deleted. Period 0926 is already submitted — send it back first.')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('the inline refusal clears when the admin starts a new Delete', async () => {
    softDeleteSoundoffs.mockResolvedValueOnce({ ok: false, error: 'Period 0926 is already submitted — send it back first.', code: 'payroll_submitted' })
    openBulk('Ann')
    fireEvent.click(await dialogBtn('Delete'))
    await screen.findByRole('alert')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await clickWhenEnabled(deleteTrigger)
    await dialog()
    expect(screen.queryByText(/Not deleted\./)).toBeNull()
  })

  it('a rejected call with the server unreachable does not refresh: the connection toast shows and the fixed sentence stays', async () => {
    stubPing({ reachable: false })
    softDeleteSoundoffs.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openBulk('Ann', 'Bea')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a rejected call shows the fixed sentence (never the caught text), records the breadcrumb, refreshes once, closes, and a retry works', async () => {
    softDeleteSoundoffs.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openBulk('Ann', 'Bea')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
    expect(toast.error).not.toHaveBeenCalledWith('Failed to find Server Action')
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'sa-soundoff:bulk-delete')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    await clickWhenEnabled(deleteTrigger)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('2 moved to Trash.', expect.anything()))
  })

  it('a rejection with no message gets the same fixed sentence', async () => {
    softDeleteSoundoffs.mockRejectedValueOnce('boom')
    openBulk('Ann')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no toast, selection kept', async () => {
    softDeleteSoundoffs.mockRejectedValueOnce(nextRedirect())
    openBulk('Ann', 'Bea')
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(softDeleteSoundoffs).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.info).not.toHaveBeenCalled()
    expect(screen.getByText('2 selected')).toBeInTheDocument()
  })
})
