import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'

// snapshotNow no longer revalidates, so this button is the only repaint. A REJECTED call
// (network drop / deploy / crash) may already have run the snapshot: show a message,
// re-enable the button, and repaint once. A returned error wrote nothing: no repaint.

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const snapshotNow = vi.hoisted(() => vi.fn())
vi.mock('../actions', () => ({ snapshotNow }))

import SnapshotNowButton from '../SnapshotNowButton'

const btn = () => screen.getByRole('button', { name: /Snapshot now|Snapshotting/ }) as HTMLButtonElement
async function clickIt() {
  await waitFor(() => expect(btn().disabled).toBe(false))
  await act(async () => { fireEvent.click(btn()) })
}

let consoleErr: ReturnType<typeof vi.spyOn>
let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing() // the server answers; the recovery refresh probes /api/public/ping first
  consoleErr = vi.spyOn(console, 'error')
  refresh.mockReset()
  snapshotNow.mockReset()
})
afterEach(() => {
  cleanup(); resetSafeRefresh()
  const noise = consoleErr.mock.calls.filter((c: unknown[]) => /not wrapped in act/.test(String(c[0])))
  consoleErr.mockRestore()
  expect(noise).toEqual([])
})

describe('SnapshotNowButton', () => {
  it('ok: shows the row count and refreshes once', async () => {
    snapshotNow.mockResolvedValue({ ok: true, rowsWritten: 7 })
    render(<SnapshotNowButton disabled={false} />)
    await clickIt()
    expect(await screen.findByText('Snapshot updated (7 rows).')).toBeTruthy()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('returned error (nothing written): shows it, no refresh, button re-enabled', async () => {
    snapshotNow.mockResolvedValue({ error: 'RPC down' })
    render(<SnapshotNowButton disabled={false} />)
    await clickIt()
    expect(await screen.findByText('RPC down')).toBeTruthy()
    await waitFor(() => expect(btn().disabled).toBe(false))
    expect(refresh).not.toHaveBeenCalled()
  })

  it('REJECTS: message shown, button re-enabled, repaints once', async () => {
    snapshotNow.mockRejectedValue(new Error('network down'))
    render(<SnapshotNowButton disabled={false} />)
    await clickIt()
    expect(await screen.findByText('Snapshot failed — check your connection and try again.')).toBeTruthy()
    await waitFor(() => expect(btn().disabled).toBe(false))
    expect(btn().textContent).toBe('Snapshot now')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('REJECTS with the server unreachable: no refresh, the connection toast is shown, the failure text stays', async () => {
    ping.setReachable(false)
    snapshotNow.mockRejectedValue(new Error('network down'))
    render(<SnapshotNowButton disabled={false} />)
    await clickIt()
    expect(await screen.findByText('Snapshot failed — check your connection and try again.')).toBeTruthy()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText('Snapshot failed — check your connection and try again.')).toBeTruthy()
  })
})
