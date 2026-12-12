import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

// The review actions no longer revalidatePath (one render per click), so the
// panel must router.refresh() itself on success — and only on success.
// Inside a QueueOptimisticProvider the shared runner moves the row, refreshes
// and toasts instead; the panel only tracks busy + the inline error.

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))

let optimisticApi: { runOptimistic: ReturnType<typeof vi.fn> } | null = null
vi.mock('@/components/admin/queue-page/QueueOptimisticContext', () => ({
  useQueueOptimistic: () => optimisticApi,
}))

import ApproveDenyButtons from '../ApproveDenyButtons'
import { DetailRefetchContext } from '../detail-refetch'

// Stands in for UrgentDetailSheet's provider: records the reason the controls ask the sheet to re-read its row with.
const refetch = vi.fn()
function inSheet(ui: React.ReactElement) {
  return <DetailRefetchContext.Provider value={refetch}>{ui}</DetailRefetchContext.Provider>
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  refresh.mockReset()
  vi.clearAllMocks()
  ping = stubPing()
  optimisticApi = null
  refetch.mockReset()
  refetch.mockReturnValue(true) // the sheet took the notice
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('ApproveDenyButtons', () => {
  it('refreshes the router once after a successful approve', async () => {
    const onApprove = vi.fn().mockResolvedValue({})
    render(<ApproveDenyButtons rowId="r1" onApprove={onApprove} onDeny={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(onApprove).toHaveBeenCalledWith('r1', '')
  })

  it('keeps both buttons disabled and shows the decision after a successful review, also after the refresh has been issued', async () => {
    const onApprove = vi.fn().mockResolvedValue({})
    render(<ApproveDenyButtons rowId="r1" onApprove={onApprove} onDeny={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await settleProbes()
    const approve = screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement
    const deny = screen.getByRole('button', { name: 'Deny' }) as HTMLButtonElement
    expect(approve.disabled).toBe(true)
    expect(deny.disabled).toBe(true)
    expect(screen.getByRole('status').textContent).toContain('Approved')
    fireEvent.click(approve)
    expect(onApprove).toHaveBeenCalledTimes(1)
  })

  it('a different row on the same instance is not settled', async () => {
    const onApprove = vi.fn().mockResolvedValue({})
    const { rerender } = render(<ApproveDenyButtons rowId="r1" onApprove={onApprove} onDeny={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    rerender(<ApproveDenyButtons rowId="r2" onApprove={onApprove} onDeny={vi.fn()} />)
    expect((screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('refreshes after a successful deny with a reason', async () => {
    const onDeny = vi.fn().mockResolvedValue({})
    render(<ApproveDenyButtons rowId="r1" onApprove={vi.fn()} onDeny={onDeny} />)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'no proof' } })
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(onDeny).toHaveBeenCalledWith('r1', 'no proof')
  })

  it('ok with the server unreachable: no router.refresh (the probe fails, the page stays as it is)', async () => {
    ping.setReachable(false)
    const onApprove = vi.fn().mockResolvedValue({})
    render(<ApproveDenyButtons rowId="r1" onApprove={onApprove} onDeny={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await settleProbes()
    expect(onApprove).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('does not refresh when the action returns an error, and shows it', async () => {
    const onApprove = vi.fn().mockResolvedValue({ error: 'Not authorised' })
    render(<ApproveDenyButtons rowId="r1" onApprove={onApprove} onDeny={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(await screen.findByText('Not authorised')).toBeTruthy()
    expect(onApprove).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.queryByRole('status')).toBeNull()
  })
})

describe('ApproveDenyButtons: a stale answer (someone else already reviewed the row), no provider', () => {
  const STALE = 'Someone else already reviewed this item — showing its current status.'

  it('shows the message and repaints through the probe even though no refresh was owed', async () => {
    const onApprove = vi.fn().mockResolvedValue({ error: STALE, stale: true })
    render(<ApproveDenyButtons rowId="r1" onApprove={onApprove} onDeny={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(await screen.findByText(STALE)).toBeTruthy()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('with no sheet to hold the notice, also toasts the message so it outlives the row the repaint removes', async () => {
    const onApprove = vi.fn().mockResolvedValue({ error: STALE, stale: true })
    render(<ApproveDenyButtons rowId="r1" onApprove={onApprove} onDeny={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(STALE, { duration: 5000 }))
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it('inside the sheet the notice lives in the sheet: no toast', async () => {
    const onApprove = vi.fn().mockResolvedValue({ error: STALE, stale: true })
    render(inSheet(<ApproveDenyButtons rowId="r1" onApprove={onApprove} onDeny={vi.fn()} />))
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(refetch).toHaveBeenCalledWith('stale'))
    await settleProbes()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('inside a sheet that ignored the late call (closed before the answer): toasts, so the stale message still outlives the row', async () => {
    refetch.mockReturnValue(false)
    const onApprove = vi.fn().mockResolvedValue({ error: STALE, stale: true })
    render(inSheet(<ApproveDenyButtons rowId="r1" onApprove={onApprove} onDeny={vi.fn()} />))
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(refetch).toHaveBeenCalledWith('stale'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(STALE, { duration: 5000 }))
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it('a plain returned error (not stale) does not toast', async () => {
    const onApprove = vi.fn().mockResolvedValue({ error: 'Not authorised' })
    render(<ApproveDenyButtons rowId="r1" onApprove={onApprove} onDeny={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(await screen.findByText('Not authorised')).toBeTruthy()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('inside the sheet: asks it to re-read with "stale" (and a success with "decided")', async () => {
    const onApprove = vi.fn().mockResolvedValueOnce({ error: STALE, stale: true }).mockResolvedValueOnce({})
    render(inSheet(<ApproveDenyButtons rowId="r1" onApprove={onApprove} onDeny={vi.fn()} />))
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(refetch).toHaveBeenCalledWith('stale'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect((screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(refetch).toHaveBeenCalledWith('decided'))
    expect(refetch).toHaveBeenCalledTimes(2)
  })

  it('a plain returned error neither refreshes nor re-reads the sheet', async () => {
    const onApprove = vi.fn().mockResolvedValue({ error: 'Not authorised' })
    render(inSheet(<ApproveDenyButtons rowId="r1" onApprove={onApprove} onDeny={vi.fn()} />))
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(await screen.findByText('Not authorised')).toBeTruthy()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(refetch).not.toHaveBeenCalled()
  })
})

describe('ApproveDenyButtons: a rejected action', () => {
  it('shows the fixed text (never the raw one) and refreshes once through the probe', async () => {
    const onApprove = vi.fn().mockRejectedValue(new Error('Failed to find Server Action'))
    render(<ApproveDenyButtons rowId="r1" onApprove={onApprove} onDeny={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(await screen.findByText('Approve failed — check your connection and try again. It may already be approved.')).toBeTruthy()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(screen.queryByText('Failed to find Server Action')).toBeNull()
  })

  it('a signed-out rejection shows the signed-out note and does not re-read the page', async () => {
    const onApprove = vi.fn().mockRejectedValue(new Error(SIGNED_OUT_BODY))
    render(<ApproveDenyButtons rowId="r1" onApprove={onApprove} onDeny={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeTruthy()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.queryByText(/Approve failed/)).toBeNull()
    await waitFor(() => expect((screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(false))
  })

  it('with the server unreachable: no refresh, connection toast shown, fixed text stays, buttons re-enable', async () => {
    ping.setReachable(false)
    const onApprove = vi.fn().mockRejectedValue(new Error('Failed to find Server Action'))
    render(<ApproveDenyButtons rowId="r1" onApprove={onApprove} onDeny={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(/Approve failed — check your connection and try again/)).toBeTruthy()
    await waitFor(() => expect((screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(false))
  })

  it('a returned error after a rejected call (refresh owed) refreshes once the server answers', async () => {
    ping.setReachable(false)
    const onApprove = vi.fn().mockRejectedValueOnce(new Error('Failed to find Server Action')).mockResolvedValueOnce({ error: 'Not authorised' })
    render(<ApproveDenyButtons rowId="r1" onApprove={onApprove} onDeny={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    await waitFor(() => expect((screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(false))
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(await screen.findByText('Not authorised')).toBeTruthy()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})

describe('ApproveDenyButtons (inside the queue shell)', () => {
  const runOptimistic = vi.fn()
  beforeEach(() => {
    runOptimistic.mockReset()
    optimisticApi = { runOptimistic }
  })

  it('approve runs through the runner with {rowId,to:approved} and does not refresh itself', async () => {
    runOptimistic.mockImplementation(async (_m, thunk) => {
      await thunk()
      return { ok: true }
    })
    const onApprove = vi.fn().mockResolvedValue({})
    render(<ApproveDenyButtons rowId="r1" onApprove={onApprove} onDeny={vi.fn()} />)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'fine' } })
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(onApprove).toHaveBeenCalledWith('r1', 'fine'))
    expect(runOptimistic).toHaveBeenCalledTimes(1)
    expect(runOptimistic.mock.calls[0][0]).toEqual({ rowId: 'r1', to: 'approved' })
    expect(refresh).not.toHaveBeenCalled()
  })

  it('deny runs through the runner with {rowId,to:denied} and calls onDeny, not onApprove', async () => {
    runOptimistic.mockImplementation(async (_m, thunk) => {
      await thunk()
      return { ok: true }
    })
    const onApprove = vi.fn().mockResolvedValue({})
    const onDeny = vi.fn().mockResolvedValue({})
    render(<ApproveDenyButtons rowId="r2" onApprove={onApprove} onDeny={onDeny} />)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'no proof' } })
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }))
    await waitFor(() => expect(onDeny).toHaveBeenCalledWith('r2', 'no proof'))
    expect(runOptimistic.mock.calls[0][0]).toEqual({ rowId: 'r2', to: 'denied' })
    expect(onApprove).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('deny with an empty note shows the validation error and never runs the runner', () => {
    render(<ApproveDenyButtons rowId="r1" onApprove={vi.fn()} onDeny={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }))
    expect(screen.getByText('A reason is required when denying.')).toBeTruthy()
    expect(runOptimistic).not.toHaveBeenCalled()
  })

  it('disables both buttons while the run is in flight, then keeps them disabled and shows the decision after an ok result', async () => {
    let finish!: (r: { ok: true }) => void
    runOptimistic.mockReturnValue(new Promise((res) => (finish = res)))
    render(<ApproveDenyButtons rowId="r1" onApprove={vi.fn()} onDeny={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    const approve = screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement
    const deny = screen.getByRole('button', { name: 'Deny' }) as HTMLButtonElement
    expect(approve.disabled).toBe(true)
    expect(deny.disabled).toBe(true)
    fireEvent.click(approve)
    expect(runOptimistic).toHaveBeenCalledTimes(1)
    await act(async () => finish({ ok: true }))
    // Settled: the sheet's row never updates from a refresh, so the buttons must stay off on the decided row.
    expect(approve.disabled).toBe(true)
    expect(deny.disabled).toBe(true)
    expect(screen.getByRole('status').textContent?.trim()).toBe('Approved')
    fireEvent.click(approve)
    expect(runOptimistic).toHaveBeenCalledTimes(1)
  })

  it('shows the final Denied decision and stays locked after an ok deny', async () => {
    runOptimistic.mockResolvedValue({ ok: true })
    render(<ApproveDenyButtons rowId="r1" onApprove={vi.fn()} onDeny={vi.fn()} />)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'no proof' } })
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }))
    await waitFor(() => expect(screen.getByRole('status').textContent?.trim()).toBe('Denied'))
    expect((screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Deny' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('an ok run asks the sheet to re-read its row with "decided"', async () => {
    runOptimistic.mockResolvedValue({ ok: true })
    render(inSheet(<ApproveDenyButtons rowId="r1" onApprove={vi.fn()} onDeny={vi.fn()} />))
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(refetch).toHaveBeenCalledWith('decided'))
    expect(refetch).toHaveBeenCalledTimes(1)
  })

  it('a stale refusal shows the error and asks the sheet to re-read with "stale" (the runner already repainted the page)', async () => {
    runOptimistic.mockResolvedValue({ ok: false, error: 'Someone else already reviewed this item — showing its current status.', stale: true })
    render(inSheet(<ApproveDenyButtons rowId="r1" onApprove={vi.fn()} onDeny={vi.fn()} />))
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(await screen.findByText('Someone else already reviewed this item — showing its current status.')).toBeTruthy()
    await waitFor(() => expect(refetch).toHaveBeenCalledWith('stale'))
    expect(refetch).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a plain failed run does not re-read the sheet', async () => {
    runOptimistic.mockResolvedValue({ ok: false, error: 'Not authorised' })
    render(inSheet(<ApproveDenyButtons rowId="r1" onApprove={vi.fn()} onDeny={vi.fn()} />))
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(await screen.findByText('Not authorised')).toBeTruthy()
    expect(refetch).not.toHaveBeenCalled()
  })

  it('shows the inline error, refocuses the textarea and re-enables when the run fails', async () => {
    runOptimistic.mockResolvedValue({ ok: false, error: 'Not authorised' })
    render(<ApproveDenyButtons rowId="r1" onApprove={vi.fn()} onDeny={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(await screen.findByText('Not authorised')).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole('textbox'))
    await waitFor(() =>
      expect((screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(false),
    )
    expect(refresh).not.toHaveBeenCalled()
  })
})
