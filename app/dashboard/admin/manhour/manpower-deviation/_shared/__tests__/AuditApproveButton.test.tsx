import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'

// Without a QueueOptimisticProvider (AllStreamsDashboard) the audit actions no
// longer revalidatePath, so the button refreshes on success — not on error.

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), dismiss: vi.fn() } }))

import { toast } from 'sonner'
import AuditApproveButton from '../AuditApproveButton'
import { DetailRefetchContext } from '../detail-refetch'
import { QueueOptimisticProvider } from '@/components/admin/queue-page/QueueOptimisticContext'

// Stands in for UrgentDetailSheet's provider: records the reason the button asks the sheet to re-read its row with.
const refetch = vi.fn()

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  refresh.mockReset()
  refetch.mockReset()
  refetch.mockReturnValue(true) // the sheet took the notice
  vi.mocked(toast.error).mockClear()
  ping = stubPing()
})

// Radix FocusScope schedules a setTimeout(0) when a dialog unmounts (it
// restores focus to the trigger). RTL's own cleanup runs last and leaves that
// timer pending as the file ends, so under load it can fire after the jsdom
// environment is torn down. Unmount ourselves, then let the timer run.
afterEach(async () => {
  cleanup()
  resetSafeRefresh()
  vi.unstubAllGlobals()
  await new Promise((resolve) => setTimeout(resolve, 0))
})

async function openAndSubmit() {
  fireEvent.click(screen.getByRole('button', { name: 'Audit & Approve' }))
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'overridden' } })
  fireEvent.click(screen.getByRole('button', { name: 'Confirm Audit & Approve' }))
}

describe('AuditApproveButton (no optimistic provider)', () => {
  it('submits and refreshes the router after success', async () => {
    const onSubmit = vi.fn().mockResolvedValue({})
    render(<AuditApproveButton rowId="r1" label="Extension" onSubmit={onSubmit} />)
    await openAndSubmit()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    // refresh() fires before the dialog's own post-submit state updates; wait
    // for the close so nothing is still in flight when the test ends.
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(onSubmit).toHaveBeenCalledWith('r1', 'overridden')
  })

  it('ok with the server unreachable: no router.refresh', async () => {
    ping.setReachable(false)
    const onSubmit = vi.fn().mockResolvedValue({})
    render(<AuditApproveButton rowId="r1" label="Extension" onSubmit={onSubmit} />)
    await openAndSubmit()
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await settleProbes()
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a returned error after a rejected call (refresh owed) refreshes once the server answers', async () => {
    ping.setReachable(false)
    const onSubmit = vi.fn().mockRejectedValueOnce(new Error('Failed to find Server Action')).mockResolvedValueOnce({ error: 'Row is no longer denied' })
    render(<AuditApproveButton rowId="r1" label="Extension" onSubmit={onSubmit} />)
    await openAndSubmit()
    expect(await screen.findByText(/Audit approve failed — check your connection/)).toBeTruthy()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm Audit & Approve' })).toBeEnabled())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Audit & Approve' }))
    expect(await screen.findByText('Row is no longer denied')).toBeTruthy()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('does not refresh when the action errors, and shows the error', async () => {
    const onSubmit = vi.fn().mockResolvedValue({ error: 'Row is no longer denied' })
    render(<AuditApproveButton rowId="r1" label="Extension" onSubmit={onSubmit} />)
    await openAndSubmit()
    expect(await screen.findByText('Row is no longer denied')).toBeTruthy()
    // The submit transition finishes after the error renders; wait for it.
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Confirm Audit & Approve' })).toBeEnabled())
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a STALE answer (row no longer denied) shows the message and repaints through the probe even though nothing was owed', async () => {
    const STALE = 'Row is no longer denied (status changed concurrently) — showing its current status.'
    const onSubmit = vi.fn().mockResolvedValue({ error: STALE, stale: true })
    render(<AuditApproveButton rowId="r1" label="Extension" onSubmit={onSubmit} />)
    await openAndSubmit()
    expect(await screen.findByText(STALE)).toBeTruthy()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm Audit & Approve' })).toBeEnabled())
  })

  it('inside the sheet: asks it to re-read with "decided" on success and "stale" on a stale answer', async () => {
    const onSubmit = vi.fn()
      .mockResolvedValueOnce({ error: 'gone', stale: true })
      .mockResolvedValueOnce({})
    render(
      <DetailRefetchContext.Provider value={refetch}>
        <AuditApproveButton rowId="r1" label="Extension" onSubmit={onSubmit} />
      </DetailRefetchContext.Provider>,
    )
    await openAndSubmit()
    await waitFor(() => expect(refetch).toHaveBeenCalledWith('stale'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm Audit & Approve' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Audit & Approve' }))
    await waitFor(() => expect(refetch).toHaveBeenCalledWith('decided'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(refetch).toHaveBeenCalledTimes(2)
  })

  it('a stale answer the sheet did not take (it was closed) toasts the message; one the sheet took does not', async () => {
    const STALE = 'Row is no longer denied (status changed concurrently) — showing its current status.'
    const onSubmit = vi.fn().mockResolvedValue({ error: STALE, stale: true })
    render(
      <DetailRefetchContext.Provider value={refetch}>
        <AuditApproveButton rowId="r1" label="Extension" onSubmit={onSubmit} />
      </DetailRefetchContext.Provider>,
    )
    await openAndSubmit()
    await waitFor(() => expect(refetch).toHaveBeenCalledWith('stale'))
    expect(toast.error).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm Audit & Approve' })).toBeEnabled())
    refetch.mockReturnValue(false)
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Audit & Approve' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(STALE, { duration: 5000 }))
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it('a REJECTED call shows a fixed sentence (not the exception text), keeps the dialog open and repaints through the probe', async () => {
    const onSubmit = vi.fn().mockRejectedValue(new Error('Failed to find Server Action'))
    render(<AuditApproveButton rowId="r1" label="Extension" onSubmit={onSubmit} />)
    await openAndSubmit()
    expect(await screen.findByText('Audit approve failed — check your connection and try again. It may already be approved.')).toBeTruthy()
    expect(screen.queryByText('Failed to find Server Action')).toBeNull()
    expect(screen.getByRole('dialog')).toBeTruthy()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a REJECTED call with the server unreachable shows the fixed sentence and does not refresh', async () => {
    ping.setReachable(false)
    const onSubmit = vi.fn().mockRejectedValue(new Error('Failed to find Server Action'))
    render(<AuditApproveButton rowId="r1" label="Extension" onSubmit={onSubmit} />)
    await openAndSubmit()
    expect(await screen.findByText(/Audit approve failed — check your connection/)).toBeTruthy()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a NEXT_REDIRECT rejection shows no error and does not refresh', async () => {
    const onSubmit = vi.fn().mockRejectedValue(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' }))
    render(<AuditApproveButton rowId="r1" label="Extension" onSubmit={onSubmit} />)
    await openAndSubmit()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm Audit & Approve' })).toBeEnabled())
    await settleProbes()
    expect(screen.queryByText(/Audit approve failed/)).toBeNull()
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('AuditApproveButton (inside the queue shell)', () => {
  it('a STALE answer is repainted once by the shared runner and the sheet is asked to re-read with "stale"; success re-reads with "decided"', async () => {
    const onSubmit = vi.fn()
      .mockResolvedValueOnce({ error: 'Row is no longer denied (status changed concurrently) — showing its current status.', stale: true })
      .mockResolvedValueOnce({})
    render(
      <QueueOptimisticProvider>
        <DetailRefetchContext.Provider value={refetch}>
          <AuditApproveButton rowId="r1" label="Extension" onSubmit={onSubmit} />
        </DetailRefetchContext.Provider>
      </QueueOptimisticProvider>,
    )
    await openAndSubmit()
    expect(await screen.findByText(/no longer denied/)).toBeTruthy()
    await waitFor(() => expect(refetch).toHaveBeenCalledWith('stale'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1)) // the runner's stale repaint, nothing else
    await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm Audit & Approve' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Audit & Approve' }))
    await waitFor(() => expect(refetch).toHaveBeenCalledWith('decided'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(refetch).toHaveBeenCalledTimes(2)
  })
})
