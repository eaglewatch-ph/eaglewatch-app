import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { renderHook, act, cleanup, waitFor } from '@testing-library/react'

const refresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))

import { useRunner } from '../useRunner'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'

describe('useRunner', () => {
  beforeEach(() => { refresh.mockReset(); stubPing() })
  afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

  it('a rejected call toasts, and refreshes once through the safe-refresh probe (h34)', async () => {
    const { result } = renderHook(() => useRunner('Saving', 'saved', 'mcdo-uir-stats:test'))
    let out: unknown
    await act(async () => { out = await result.current.run('k', () => Promise.reject(new Error('net')), 'ok') })
    expect(out).toBeNull()
    expect(toast.error).toHaveBeenCalled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(result.current.busy).toBeNull()
  })

  it('a success and a returned error never refresh from here (actions revalidate)', async () => {
    const { result } = renderHook(() => useRunner('Saving', 'saved', 'mcdo-uir-stats:test'))
    await act(async () => { await result.current.run('k', async () => ({ ok: true as const, data: 1 }), 'Done') })
    await act(async () => { await result.current.run('k', async () => ({ error: 'nope' }), 'Done') })
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.success).toHaveBeenCalledWith('Done')
    expect(toast.error).toHaveBeenCalledWith('nope')
  })
  it('an ok that revalidates nothing still runs the refresh an earlier failed probe left owed (#2110)', async () => {
    const ping = stubPing({ reachable: false })
    const { result } = renderHook(() => useRunner('Saving', 'saved', 'mcdo-uir-stats:test'))
    await act(async () => { await result.current.run('k', () => Promise.reject(new Error('net')), 'ok') })
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled() // the probe failed: the Retry toast is up and a refresh is owed
    ping.setReachable(true)
    await act(async () => { await result.current.run('t', async () => ({ ok: true as const, data: 1 }), 'Done', { revalidates: false }) })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('an ok that DID revalidate drops the owed refresh (the action already refreshed the page)', async () => {
    const ping = stubPing({ reachable: false })
    const { result } = renderHook(() => useRunner('Saving', 'saved', 'mcdo-uir-stats:test'))
    await act(async () => { await result.current.run('k', () => Promise.reject(new Error('net')), 'ok') })
    await settleProbes()
    ping.setReachable(true)
    await act(async () => { await result.current.run('t', async () => ({ ok: true as const, data: 1 }), 'Done') })
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })
})
