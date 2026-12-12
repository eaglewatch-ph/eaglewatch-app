// @vitest-environment jsdom
// app/dashboard/admin/website-leads/trash/TrashClient.refresh-pending.test.tsx
//
// Restore / purge repaint through the safe refresh (probe, then router.refresh()). Until the refreshed rows land the restored row is still listed,
// so its buttons must stay disabled: a second click would hit a lead that is no longer in the Trash. The "slow server" is a state update made by the
// router refresh mock that suspends a sibling until the test releases it (as in TapToRefreshBanner.pending.test.tsx): it holds the row's busy state
// only when the refresh runs inside TrashClient's own transition (the `startTransition` option of safeRefresh).
import { Suspense, use, useState } from 'react'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react'
import { stubPing, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

const { restoreLead, purgeLead, refresh } = vi.hoisted(() => ({ restoreLead: vi.fn(), purgeLead: vi.fn(), refresh: vi.fn() }))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
vi.mock('../actions', () => ({ restoreLead, purgeLead }))

import TrashClient, { type TrashRow } from './TrashClient'

const ROW: TrashRow = {
  id: 'trash-1',
  kind: 'inquiry',
  label: 'Test Lead',
  status: 'new',
  leadCreatedAt: '2026-11-01T02:00:00.000Z',
  deletedAt: '2026-11-02T02:00:00.000Z',
  deletedByName: 'Admin Tester',
}

let holdServerRefresh: () => () => void

function Rows() {
  const [gate, setGate] = useState<Promise<void> | null>(null)
  holdServerRefresh = () => {
    let release!: () => void
    setGate(new Promise<void>((resolve) => { release = resolve }))
    return release
  }
  if (gate) use(gate)
  return <p>rows</p>
}

function Harness() {
  return (
    <>
      <Suspense fallback={<p>loading</p>}><Rows /></Suspense>
      <TrashClient rows={[ROW]} canManage truncated={false} />
    </>
  )
}

beforeEach(() => { vi.clearAllMocks(); stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('TrashClient — a successful restore / purge keeps the row locked until the refreshed rows land', () => {
  it('restore', async () => {
    restoreLead.mockResolvedValue({ ok: true })
    let release: () => void = () => {}
    refresh.mockImplementationOnce(() => { release = holdServerRefresh() })
    render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await act(async () => { await Promise.resolve() })
    // The action returned and the refresh started, but its rows have not landed: the row is still listed and still locked.
    expect(restoreLead).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Working…' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Delete forever' })).toBeDisabled()
    // The refreshed rows land: the lock lifts.
    await act(async () => { release() })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Restore' })).toBeEnabled())
  })

  it('purge', async () => {
    purgeLead.mockResolvedValue({ ok: true })
    let release: () => void = () => {}
    refresh.mockImplementationOnce(() => { release = holdServerRefresh() })
    render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete forever' }))
    fireEvent.click(screen.getByRole('button', { name: 'Permanently delete' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await act(async () => { await Promise.resolve() })
    expect(purgeLead).toHaveBeenCalledTimes(1)
    // Back at the first stage of the two-click confirm, with every button of the row still locked.
    expect(screen.getByRole('button', { name: 'Working…' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Delete forever' })).toBeDisabled()
    await act(async () => { release() })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Restore' })).toBeEnabled())
  })
})

describe('TrashClient — a rejected restore / purge keeps the row locked until its recovery refresh lands', () => {
  it('restore rejects', async () => {
    restoreLead.mockRejectedValue(new TypeError('Failed to fetch'))
    let release: () => void = () => {}
    refresh.mockImplementationOnce(() => { release = holdServerRefresh() })
    render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await act(async () => { await Promise.resolve() })
    // The call rejected (it may have landed with only the response lost) and the recovery refresh started, but its rows have not landed.
    expect(restoreLead).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Working…' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Delete forever' })).toBeDisabled()
    await act(async () => { release() })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Restore' })).toBeEnabled())
  })

  it('purge rejects', async () => {
    purgeLead.mockRejectedValue(new TypeError('Failed to fetch'))
    let release: () => void = () => {}
    refresh.mockImplementationOnce(() => { release = holdServerRefresh() })
    render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete forever' }))
    fireEvent.click(screen.getByRole('button', { name: 'Permanently delete' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await act(async () => { await Promise.resolve() })
    expect(purgeLead).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Working…' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Delete forever' })).toBeDisabled()
    await act(async () => { release() })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Restore' })).toBeEnabled())
  })
})

describe('TrashClient — a returned error that owes a refresh keeps the row locked until the refresh lands', () => {
  // First click: the call rejects while the server is unreachable, so the recovery refresh is left owed (toast + armed retry). Second click: the
  // server answers with a returned error, which owes that refresh now (the action revalidates nothing).
  async function oweThenFail(action: typeof restoreLead, pressFirst: () => void, pressSecond: () => void) {
    const ping = stubPing({ reachable: false })
    action.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    render(<Harness />)
    pressFirst()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Restore' })).toBeEnabled())
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    action.mockResolvedValueOnce({ error: 'Lead not found' })
    let release: () => void = () => {}
    refresh.mockImplementationOnce(() => { release = holdServerRefresh() })
    pressSecond()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await act(async () => { await Promise.resolve() })
    expect(action).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('button', { name: 'Working…' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Delete forever' })).toBeDisabled()
    await act(async () => { release() })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Restore' })).toBeEnabled())
  }

  it('restore returns an error', async () => {
    const press = () => fireEvent.click(screen.getByRole('button', { name: 'Restore' }))
    await oweThenFail(restoreLead, press, press)
  })

  it('purge returns an error', async () => {
    const first = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Delete forever' }))
      fireEvent.click(screen.getByRole('button', { name: 'Permanently delete' }))
    }
    const second = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Delete forever' }))
      fireEvent.click(screen.getByRole('button', { name: 'Permanently delete' }))
    }
    await oweThenFail(purgeLead, first, second)
  })
})
