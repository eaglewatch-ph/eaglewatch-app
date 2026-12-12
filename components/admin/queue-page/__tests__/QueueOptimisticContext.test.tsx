import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import type { TransitionResult } from '../types'
import { nextRedirect } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))

import { QueueOptimisticProvider, useQueueOptimistic } from '../QueueOptimisticContext'

const MAYBE = 'That change failed — check your connection and try again. It may already be saved.'

const action = vi.fn()

function Probe() {
  const api = useQueueOptimistic()!
  const [settled, setSettled] = useState<string>('none')
  return (
    <div>
      <button
        onClick={async () => {
          const r: TransitionResult = await api.runOptimistic({ rowId: 'r1', to: 'acknowledged' }, () => action())
          setSettled(JSON.stringify(r))
        }}
      >
        run
      </button>
      <output data-testid="moves">{api.moves.length}</output>
      <output data-testid="settled">{settled}</output>
    </div>
  )
}

const mount = () => render(<QueueOptimisticProvider><Probe /></QueueOptimisticProvider>)
const run = () => fireEvent.click(screen.getByRole('button', { name: 'run' }))
const settled = () => screen.getByTestId('settled').textContent
const moves = () => screen.getByTestId('moves').textContent

let ping: ReturnType<typeof stubPing>
beforeEach(() => { ping = stubPing() }) // the server answers; every refresh probes /api/public/ping first
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks(); vi.unstubAllGlobals() })

describe('QueueOptimisticContext failure contract (REAL provider)', () => {
  it('a REJECTED action: fixed sentence (never the thrown text), one toast, ONE refresh, breadcrumb, move rolled back, promise settles, retry works', async () => {
    action.mockRejectedValueOnce(new Error('Failed to find Server Action "abc123"'))
    mount()
    run()
    await waitFor(() => expect(settled()).toBe(JSON.stringify({ ok: false, error: MAYBE, uncertain: true })))
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.error).toHaveBeenCalledWith(MAYBE, { duration: 5000 })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'queue:optimistic')
    await waitFor(() => expect(moves()).toBe('0'))

    action.mockResolvedValueOnce({ ok: true })
    run()
    await waitFor(() => expect(settled()).toBe(JSON.stringify({ ok: true })))
    expect(action).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2)) // the retry's success refresh
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it('a RETURNED definite refusal: its text as ONE toast, ZERO refreshes, rolled back, settles, retry works', async () => {
    action.mockResolvedValueOnce({ ok: false, error: 'Denied' })
    mount()
    run()
    await waitFor(() => expect(settled()).toBe(JSON.stringify({ ok: false, error: 'Denied' })))
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.error).toHaveBeenCalledWith('Denied', { duration: 5000 })
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
    await waitFor(() => expect(moves()).toBe('0'))

    action.mockResolvedValueOnce({ ok: true })
    run()
    await waitFor(() => expect(settled()).toBe(JSON.stringify({ ok: true })))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a RETURNED { ok:false, uncertain:true } refusal: its text as ONE toast, ONE refresh, rolled back, settles, retry works', async () => {
    action.mockResolvedValueOnce({ ok: false, error: 'Could not confirm it saved — check before retrying.', uncertain: true })
    mount()
    run()
    await waitFor(() => expect(settled()).toBe(JSON.stringify({
      ok: false, error: 'Could not confirm it saved — check before retrying.', uncertain: true,
    })))
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.error).toHaveBeenCalledWith('Could not confirm it saved — check before retrying.', { duration: 5000 })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(moves()).toBe('0'))

    action.mockResolvedValueOnce({ ok: true })
    run()
    await waitFor(() => expect(settled()).toBe(JSON.stringify({ ok: true })))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it('a RETURNED { error, stale: true } refusal (someone else decided the row): its text as ONE toast, ONE refresh, rolled back, settles with stale', async () => {
    action.mockResolvedValueOnce({ error: 'Someone else already reviewed this item — showing its current status.', stale: true })
    mount()
    run()
    await waitFor(() => expect(settled()).toBe(JSON.stringify({
      ok: false, error: 'Someone else already reviewed this item — showing its current status.', stale: true,
    })))
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.error).toHaveBeenCalledWith('Someone else already reviewed this item — showing its current status.', { duration: 5000 })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(moves()).toBe('0'))
    expect(breadcrumb).not.toHaveBeenCalled()
  })

  it('the { ok:false, stale:true } shape carries stale and refreshes once too', async () => {
    action.mockResolvedValueOnce({ ok: false, error: 'Already decided', stale: true })
    mount()
    run()
    await waitFor(() => expect(settled()).toBe(JSON.stringify({ ok: false, error: 'Already decided', stale: true })))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a NEXT_REDIRECT rejection is quiet: no toast, no refresh, no breadcrumb, the promise settles, the move rolls back, a retry works', async () => {
    action.mockRejectedValueOnce(nextRedirect())
    mount()
    run()
    await waitFor(() => expect(settled()).toBe(JSON.stringify({ ok: false, error: '' })))
    expect(toast.error).not.toHaveBeenCalled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
    await waitFor(() => expect(moves()).toBe('0'))

    action.mockResolvedValueOnce({ ok: true })
    run()
    await waitFor(() => expect(settled()).toBe(JSON.stringify({ ok: true })))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('the { error } shape (no ok key) carries `uncertain` too', async () => {
    action.mockResolvedValueOnce({ error: 'Maybe saved', uncertain: true })
    mount()
    run()
    await waitFor(() => expect(settled()).toBe(JSON.stringify({ ok: false, error: 'Maybe saved', uncertain: true })))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})

describe('QueueOptimisticContext suppressErrorToast (the store-closed prompt owns the message)', () => {
  it('a quiet failure shows no toast and no refresh, rolls the move back, and settles with the empty error', async () => {
    action.mockResolvedValueOnce({ ok: false, error: '', suppressErrorToast: true })
    mount()
    run()
    await waitFor(() => expect(settled()).toBe('{"ok":false,"error":""}'))
    expect(toast.error).not.toHaveBeenCalled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    await waitFor(() => expect(moves()).toBe('0'))
  })
})

// #2109: the runner's refreshes go through the probe, inside the same transition, so a dead connection cannot hard-reload the page and the
// move holds until the refresh is decided; the promise still resolves BEFORE the probe settles (dialogs close at once).
describe('QueueOptimisticContext safe refresh (#2109)', () => {
  /** Holds the ping open until `release()` so a test can look at the world while the probe is in flight. */
  function holdPing() {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    ping.fetch.mockImplementation(async () => { await gate; return { ok: true, status: 204 } as Response })
    return release
  }

  it('success: the move stays pending until the probe + refresh finish, and the promise resolves before the probe settles', async () => {
    const release = holdPing()
    action.mockResolvedValueOnce({ ok: true })
    mount()
    run()
    await waitFor(() => expect(settled()).toBe(JSON.stringify({ ok: true })))
    expect(moves()).toBe('1') // still held: the probe has not answered
    expect(refresh).not.toHaveBeenCalled()
    release()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(moves()).toBe('0'))
  })

  it('success with the server unreachable: no router.refresh, the row rolls back, the connection-lost toast shows', async () => {
    ping.setReachable(false)
    action.mockResolvedValueOnce({ ok: true })
    mount()
    run()
    await waitFor(() => expect(settled()).toBe(JSON.stringify({ ok: true })))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    await waitFor(() => expect(moves()).toBe('0'))
  })

  it('a returned error settles a refresh an earlier unreachable save owed; without one it does not refresh', async () => {
    ping.setReachable(false)
    action.mockRejectedValueOnce(new Error('network down'))
    mount()
    run()
    await waitFor(() => expect(settled()).toBe(JSON.stringify({ ok: false, error: MAYBE, uncertain: true })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled() // unreachable: the refresh is owed
    ping.setReachable(true)
    action.mockResolvedValueOnce({ ok: false, error: 'Denied' })
    run()
    await waitFor(() => expect(settled()).toBe(JSON.stringify({ ok: false, error: 'Denied' })))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1)) // owed refresh settled

    action.mockResolvedValueOnce({ ok: false, error: 'Denied again' })
    run()
    await waitFor(() => expect(settled()).toBe(JSON.stringify({ ok: false, error: 'Denied again' })))
    await settleProbes()
    expect(refresh).toHaveBeenCalledTimes(1) // nothing owed this time
  })

  it('a quiet (suppressErrorToast) result still settles an owed refresh', async () => {
    ping.setReachable(false)
    action.mockRejectedValueOnce(new Error('network down'))
    mount()
    run()
    await waitFor(() => expect(settled()).toBe(JSON.stringify({ ok: false, error: MAYBE, uncertain: true })))
    await settleProbes()
    ping.setReachable(true)
    action.mockResolvedValueOnce({ ok: false, error: '', suppressErrorToast: true })
    run()
    await waitFor(() => expect(settled()).toBe('{"ok":false,"error":""}'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejection does not report the server as reached: the unreachable toast it raised stays up', async () => {
    ping.setReachable(false)
    action.mockRejectedValueOnce(new Error('network down'))
    mount()
    run()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(toast.dismiss).not.toHaveBeenCalledWith(SAFE_REFRESH_TOAST_ID)
  })

  it('a returned result reports the server as reached (dismisses the connection-lost toast)', async () => {
    action.mockResolvedValueOnce({ ok: false, error: 'Denied' })
    mount()
    run()
    await waitFor(() => expect(settled()).toBe(JSON.stringify({ ok: false, error: 'Denied' })))
    expect(toast.dismiss).toHaveBeenCalledWith(SAFE_REFRESH_TOAST_ID)
  })
})
