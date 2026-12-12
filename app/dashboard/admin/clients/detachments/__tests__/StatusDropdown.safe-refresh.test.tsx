import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { TERMINATION_COPY } from '@/lib/detachments/termination'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-10-07' }))
const updateDetachmentStatus = vi.fn()
vi.mock('../actions', () => ({ updateDetachmentStatus: (...a: unknown[]) => updateDetachmentStatus(...a) }))
const undoDetachmentStatusChange = vi.fn()
vi.mock('../bulk-actions', () => ({ undoDetachmentStatusChange: (...a: unknown[]) => undoDetachmentStatusChange(...a) }))

import StatusDropdown from '../StatusDropdown'

const REJECTED = 'Status change failed — check your connection and try again. It may already be applied.'
const renderPill = () =>
  render(<StatusDropdown id="det-1" name="Alpha Mall" value="operational" startDate={null} endDate={null} />)
const pick = (value: string) => fireEvent.change(screen.getByLabelText('Status of Alpha Mall'), { target: { value } })

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing() // the refresh probes /api/public/ping first: the server answers unless a test flips it
  for (const m of [refresh, breadcrumb, updateDetachmentStatus, undoDetachmentStatusChange, toast.success, toast.error]) m.mockReset()
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('StatusDropdown: repaints through the reachability probe', () => {
  it('ok: exactly one refresh, after the probe, and the pill unlocks', async () => {
    updateDetachmentStatus.mockResolvedValueOnce({ ok: true, undoToken: null })
    renderPill()
    pick('single_post')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await settleProbes()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(toast.success).toHaveBeenCalledWith('“Alpha Mall” set to Single Post', undefined)
    expect(screen.getByLabelText('Status of Alpha Mall')).toBeEnabled()
  })

  it('ok with the server unreachable: no refresh, the connection toast is shown', async () => {
    ping.setReachable(false)
    updateDetachmentStatus.mockResolvedValueOnce({ ok: true, undoToken: null })
    renderPill()
    pick('single_post')
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('the Undo in the success toast repaints once more once the undo returned', async () => {
    updateDetachmentStatus.mockResolvedValueOnce({ ok: true, undoToken: 'tok-1' })
    undoDetachmentStatusChange.mockResolvedValueOnce({ ok: true, skipped: 0, message: 'Restored “Alpha Mall”' })
    renderPill()
    pick('single_post')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await act(async () => toast.success.mock.calls[0][1].action.onClick())
    await waitFor(() => expect(undoDetachmentStatusChange).toHaveBeenCalledWith('tok-1'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))
  })

  it('a stale refusal refreshes once so the pill self-heals, and toasts the refusal', async () => {
    updateDetachmentStatus.mockResolvedValueOnce({ ok: false, error: TERMINATION_COPY.stale })
    renderPill()
    pick('single_post')
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(TERMINATION_COPY.stale))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect((screen.getByLabelText('Status of Alpha Mall') as HTMLSelectElement).value).toBe('operational')
  })

  it('any other returned error does not refresh (nothing is out of date)', async () => {
    updateDetachmentStatus.mockResolvedValueOnce({ ok: false, error: 'No access.' })
    renderPill()
    pick('single_post')
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('No access.'))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
  })

  it('a rejection shows the fixed sentence (never the caught text), leaves a breadcrumb, reverts the pill and re-reads once', async () => {
    updateDetachmentStatus.mockRejectedValueOnce(new Error('Read-only access'))
    renderPill()
    pick('single_post')
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(REJECTED))
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'detachments:status')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect((screen.getByLabelText('Status of Alpha Mall') as HTMLSelectElement).value).toBe('operational')
  })

  it('a rejection with the server unreachable: no refresh, the connection toast is shown, the fixed sentence stays', async () => {
    ping.setReachable(false)
    updateDetachmentStatus.mockRejectedValueOnce(new Error('network'))
    renderPill()
    pick('single_post')
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(REJECTED))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })
})
