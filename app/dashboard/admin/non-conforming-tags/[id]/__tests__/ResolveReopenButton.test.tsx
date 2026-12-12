import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { nextRedirect } from '@/__tests__/helpers/confirm-dialog'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import ResolveReopenButton from '../ResolveReopenButton'

// resolve/reopenNonConformingTag no longer revalidatePath — this button's
// router.refresh() is the only repaint of the detail page.
const { refresh, resolve, reopen } = vi.hoisted(() => ({ refresh: vi.fn(), resolve: vi.fn(), reopen: vi.fn() }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('../../actions', () => ({ resolveNonConformingTag: resolve, reopenNonConformingTag: reopen }))

describe('ResolveReopenButton', () => {
  let ping: ReturnType<typeof stubPing>
  beforeEach(() => { vi.clearAllMocks(); ping = stubPing() })
  afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

  it.each([
    ['Resolve', false, () => resolve],
    ['Reopen', true, () => reopen],
  ] as const)('%s: refreshes once on ok', async (label, isResolved, pick) => {
    pick().mockResolvedValueOnce({ ok: true })
    render(<ResolveReopenButton id="t1" isResolved={isResolved} canEdit />)
    fireEvent.click(screen.getByRole('button', { name: label }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(pick()).toHaveBeenCalledWith('t1')
  })

  it('shows the error and does not refresh when the action returns one', async () => {
    resolve.mockResolvedValueOnce({ error: 'nope' })
    render(<ResolveReopenButton id="t1" isResolved={false} canEdit />)
    fireEvent.click(screen.getByRole('button', { name: 'Resolve' }))
    await screen.findByText('nope')
    expect(refresh).not.toHaveBeenCalled()
  })

  it.each([
    ['Resolve', false, () => resolve],
    ['Reopen', true, () => reopen],
  ] as const)('%s: a REJECTED call shows a short message, refreshes once (the update may have landed) and re-enables the button', async (label, isResolved, pick) => {
    pick().mockRejectedValueOnce(new Error('Failed to find Server Action'))
    render(<ResolveReopenButton id="t1" isResolved={isResolved} canEdit />)
    fireEvent.click(screen.getByRole('button', { name: label }))
    expect(await screen.findByText(`${label} failed — check your connection and try again.`)).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: label })).toBeEnabled())
  })

  it('a REJECTED call with the server unreachable: no refresh, the connection toast shows, the message stays', async () => {
    ping.setReachable(false)
    resolve.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    render(<ResolveReopenButton id="t1" isResolved={false} canEdit />)
    fireEvent.click(screen.getByRole('button', { name: 'Resolve' }))
    expect(await screen.findByText('Resolve failed — check your connection and try again.')).toBeInTheDocument()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a returned error after an unreachable rejection still runs the refresh the rejected call left owed', async () => {
    ping.setReachable(false)
    resolve.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    render(<ResolveReopenButton id="t1" isResolved={false} canEdit />)
    fireEvent.click(screen.getByRole('button', { name: 'Resolve' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    resolve.mockResolvedValueOnce({ error: 'nope' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Resolve' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Resolve' }))
    await screen.findByText('nope')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a NEXT_REDIRECT rejection shows nothing and refreshes nothing', async () => {
    resolve.mockRejectedValueOnce(nextRedirect())
    render(<ResolveReopenButton id="t1" isResolved={false} canEdit />)
    fireEvent.click(screen.getByRole('button', { name: 'Resolve' }))
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Resolve' })).toBeEnabled())
    await settleProbes()
    expect(screen.queryByText(/failed/)).toBeNull()
    expect(refresh).not.toHaveBeenCalled()
  })
})
