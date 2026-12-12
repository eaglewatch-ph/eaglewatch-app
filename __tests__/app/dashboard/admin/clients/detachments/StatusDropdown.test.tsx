// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { nextRedirect } from '@/__tests__/helpers/confirm-dialog'

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn(), dismiss: vi.fn() }) }))
vi.mock('@/app/dashboard/admin/clients/detachments/actions', () => ({ updateDetachmentStatus: vi.fn() }))
vi.mock('@/app/dashboard/admin/clients/detachments/bulk-actions', () => ({ undoDetachmentStatusChange: vi.fn() }))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-10-07' }))

import { toast } from 'sonner'
import { updateDetachmentStatus } from '@/app/dashboard/admin/clients/detachments/actions'
import { undoDetachmentStatusChange } from '@/app/dashboard/admin/clients/detachments/bulk-actions'
import StatusDropdown from '@/app/dashboard/admin/clients/detachments/StatusDropdown'

const MAYBE_APPLIED = 'Status change failed — check your connection and try again. It may already be applied.'
const update = vi.mocked(updateDetachmentStatus)
const undo = vi.mocked(undoDetachmentStatusChange)

function setup(over: Partial<React.ComponentProps<typeof StatusDropdown>> = {}) {
  const props = { id: 'a', name: 'Alpha', value: 'operational', startDate: '2026-01-01', endDate: null, ...over } as React.ComponentProps<typeof StatusDropdown>
  const view = render(<StatusDropdown {...props} />)
  const select = screen.getByLabelText('Status of Alpha') as HTMLSelectElement
  return Object.assign(select, { rerenderWith: (next: Partial<React.ComponentProps<typeof StatusDropdown>>) => view.rerender(<StatusDropdown {...props} {...next} />) })
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => { vi.clearAllMocks(); vi.stubGlobal('alert', vi.fn()); ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('StatusDropdown', () => {
  it('Terminated opens the date dialog without calling the action; Cancel restores the select', () => {
    const select = setup()
    fireEvent.change(select, { target: { value: 'terminated' } })
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(update).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(select.value).toBe('operational')
  })

  it('confirming terminates with the date, offers Undo, and Undo replays the token then refreshes', async () => {
    update.mockResolvedValue({ ok: true, undoToken: 'tok' })
    undo.mockResolvedValue({ ok: true, restored: 1, skipped: 0, message: 'Restored 1 store.' })
    const select = setup()
    fireEvent.change(select, { target: { value: 'terminated' } })
    fireEvent.click(screen.getByRole('button', { name: 'Terminate' }))
    await waitFor(() => expect(update).toHaveBeenCalledWith('a', 'terminated', { endDate: '2026-10-07', expectedStatus: 'operational' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    const opts = vi.mocked(toast.success).mock.calls[0][1] as { action: { label: string; onClick: () => void } }
    expect(opts.action.label).toBe('Undo')
    refresh.mockClear()
    opts.action.onClick()
    await waitFor(() => expect(undo).toHaveBeenCalledWith('tok'))
    await waitFor(() => expect(refresh).toHaveBeenCalled())
  })

  it('reactivating a dated store asks why; "mistake" is sent as a reopen choice', async () => {
    update.mockResolvedValue({ ok: true, undoToken: null })
    const select = setup({ value: 'terminated', endDate: '2026-09-01' })
    fireEvent.change(select, { target: { value: 'operational' } })
    expect(update).not.toHaveBeenCalled()
    fireEvent.click(screen.getByLabelText(/was a mistake/))
    fireEvent.click(screen.getByRole('button', { name: 'Reactivate' }))
    await waitFor(() => expect(update).toHaveBeenCalledWith('a', 'operational', { reopen: { kind: 'mistake' }, expectedStatus: 'terminated' }))
  })

  it('reactivating an undated terminated store calls the action directly', async () => {
    update.mockResolvedValue({ ok: true, undoToken: null })
    const select = setup({ value: 'terminated', endDate: null })
    fireEvent.change(select, { target: { value: 'operational' } })
    expect(screen.queryByRole('dialog')).toBeNull()
    await waitFor(() => expect(update).toHaveBeenCalledWith('a', 'operational', { expectedStatus: 'terminated' }))
  })

  it('a direct change that succeeds toasts and refreshes', async () => {
    update.mockResolvedValue({ ok: true, undoToken: null })
    const select = setup()
    fireEvent.change(select, { target: { value: 'single_post' } })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.success).toHaveBeenCalledWith('“Alpha” set to Single Post', undefined)
  })

  it('a failed direct change shows the error toast, reverts the select, and does not refresh', async () => {
    update.mockResolvedValue({ ok: false, error: 'Could not change the store\'s status. Try again.' })
    const select = setup()
    fireEvent.change(select, { target: { value: 'single_post' } })
    await waitFor(() => expect(update).toHaveBeenCalledWith('a', 'single_post', { expectedStatus: 'operational' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not change the store\'s status. Try again.'))
    expect(select.value).toBe('operational')
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a STALE refusal toasts, reverts the select AND refreshes so the pill self-heals', async () => {
    update.mockResolvedValue({ ok: false, error: 'This store was changed since — reload and try again.' })
    const select = setup()
    fireEvent.change(select, { target: { value: 'single_post' } })
    await waitFor(() => expect(update).toHaveBeenCalledWith('a', 'single_post', { expectedStatus: 'operational' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('This store was changed since — reload and try again.'))
    expect(select.value).toBe('operational')
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a rejected call toasts the fixed sentence (never the caught text), records the breadcrumb, reverts and re-reads once', async () => {
    update.mockRejectedValue(new Error('Only admins can change a store\'s status or termination date.'))
    const select = setup()
    fireEvent.change(select, { target: { value: 'single_post' } })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(MAYBE_APPLIED))
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining('Only admins'))
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'detachments:status')
    expect(select.value).toBe('operational')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejected call with the server unreachable: no refresh, the connection toast is shown, the fixed sentence stays and the pill is reverted and enabled', async () => {
    ping.setReachable(false)
    update.mockRejectedValue(new Error('network'))
    const select = setup()
    fireEvent.change(select, { target: { value: 'single_post' } })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(MAYBE_APPLIED))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(select).not.toBeDisabled())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(select.value).toBe('operational')
  })

  it('a returned error inside the date dialog after an unreachable rejection owes the refresh to the dialog close (no refresh under the open dialog)', async () => {
    ping.setReachable(false)
    update.mockRejectedValueOnce(new Error('network'))
    const select = setup()
    fireEvent.change(select, { target: { value: 'single_post' } })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(select).not.toBeDisabled())
    expect(refresh).not.toHaveBeenCalled()
    // the server is back; the user opens the date dialog and gets a returned error (nothing revalidated)
    ping.setReachable(true)
    update.mockResolvedValue({ ok: false, error: 'Boom' })
    fireEvent.change(select, { target: { value: 'terminated' } })
    fireEvent.click(screen.getByRole('button', { name: 'Terminate' }))
    await waitFor(() => expect(screen.getByText('Boom')).toBeTruthy())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled() // the dialog is still open
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  // Recovery (the pill keeps its own `shown` copy of the `value` prop): three outcomes of a REJECTED write.
  it('recovery 1 — committed but rejected: the fresh read returns the NEW status and the pill shows it', async () => {
    update.mockRejectedValue(new Error('network'))
    const select = setup()
    fireEvent.change(select, { target: { value: 'single_post' } })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(select.value).toBe('operational') // reverted to the last server-confirmed value until the read lands
    select.rerenderWith({ value: 'single_post' }) // router.refresh() lands: the page now says single_post
    await waitFor(() => expect(select.value).toBe('single_post'))
  })

  it('recovery 2 — NOT committed: the fresh read returns the OLD status and the pill never shows the requested one', async () => {
    update.mockRejectedValue(new Error('network'))
    const select = setup()
    fireEvent.change(select, { target: { value: 'single_post' } })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    select.rerenderWith({ value: 'operational' }) // the read lands unchanged: the write did not arrive
    await new Promise((r) => setTimeout(r, 30)) // let the value effect run
    expect(select.value).toBe('operational')
    expect(select).not.toBeDisabled()
    expect(refresh).toHaveBeenCalledTimes(1) // the read landed, so nothing re-reads again
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('recovery 3 — the re-read never lands: the last confirmed status shows with the "may already be applied" sentence', async () => {
    update.mockRejectedValue(new Error('network'))
    const select = setup()
    fireEvent.change(select, { target: { value: 'single_post' } })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(MAYBE_APPLIED))
    await waitFor(() => expect(select).not.toBeDisabled())
    expect(select.value).toBe('operational') // never the requested state presented as confirmed
    expect(toast.success).not.toHaveBeenCalled()
    // No read arrived, so the user retries from the LAST CONFIRMED status (not from the requested one).
    update.mockClear()
    fireEvent.change(select, { target: { value: 'single_post' } })
    await waitFor(() => expect(update).toHaveBeenCalledWith('a', 'single_post', { expectedStatus: 'operational' }))
  })

  it('a server error inside the date dialog stays in the dialog (no toast)', async () => {
    update.mockResolvedValue({ ok: false, error: 'Boom' })
    const select = setup()
    fireEvent.change(select, { target: { value: 'terminated' } })
    fireEvent.click(screen.getByRole('button', { name: 'Terminate' }))
    await waitFor(() => expect(screen.getByText('Boom')).toBeTruthy())
    expect(toast.error).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a STALE refusal inside the date dialog stays in the dialog (no toast) and refreshes', async () => {
    update.mockResolvedValue({ ok: false, error: 'This store was changed since — reload and try again.' })
    const select = setup()
    fireEvent.change(select, { target: { value: 'terminated' } })
    fireEvent.click(screen.getByRole('button', { name: 'Terminate' }))
    await waitFor(() => expect(screen.getByText('This store was changed since — reload and try again.')).toBeTruthy())
    expect(toast.error).not.toHaveBeenCalled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a redacted server throw gets the "may already be applied" sentence, not the boilerplate, never alert()s, and re-reads once', async () => {
    update.mockRejectedValue(Object.assign(new Error('An error occurred in the Server Components render.'), { digest: '42' }))
    const select = setup()
    fireEvent.change(select, { target: { value: 'single_post' } })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(MAYBE_APPLIED))
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining('Server Components render'))
    expect(globalThis.alert).not.toHaveBeenCalled()
    expect(select.value).toBe('operational') // reverted to the last server-confirmed status
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1)) // the authoritative re-read
  })

  it('a thrown value with no message shows the same fixed sentence', async () => {
    update.mockRejectedValue('boom')
    const select = setup()
    fireEvent.change(select, { target: { value: 'single_post' } })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(MAYBE_APPLIED))
  })

  it('stays silent on a NEXT_REDIRECT rejection (navigation is under way)', async () => {
    update.mockRejectedValue(nextRedirect())
    const select = setup()
    fireEvent.change(select, { target: { value: 'single_post' } })
    await waitFor(() => expect(update).toHaveBeenCalled())
    await waitFor(() => expect(select).not.toBeDisabled())
    expect(toast.error).not.toHaveBeenCalled()
    expect(globalThis.alert).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
})
