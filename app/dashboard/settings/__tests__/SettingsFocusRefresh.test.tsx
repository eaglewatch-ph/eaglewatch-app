/**
 * @vitest-environment jsdom
 */
// app/dashboard/settings/__tests__/SettingsFocusRefresh.test.tsx
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'

const refresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
const toastError = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast: { error: toastError, dismiss: vi.fn() } }))

import SettingsFocusRefresh, { FOCUS_REFRESH_MIN_HIDDEN_MS } from '../SettingsFocusRefresh'

const fetchMock = vi.fn()
let onLine = true

const setVisibility = async (state: 'visible' | 'hidden') => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
}

beforeEach(() => {
  vi.useFakeTimers()
  onLine = true
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => onLine)
  fetchMock.mockResolvedValue({ ok: true, status: 204 })
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks()
  Reflect.deleteProperty(document, 'visibilityState')
  refresh.mockReset(); toastError.mockReset(); fetchMock.mockReset()
})

describe('SettingsFocusRefresh', () => {
  it('does not refresh on first mount', async () => {
    render(<SettingsFocusRefresh />)
    await act(async () => { await vi.advanceTimersByTimeAsync(FOCUS_REFRESH_MIN_HIDDEN_MS * 2) })
    expect(refresh).not.toHaveBeenCalled()
  })

  it('refreshes when the tab returns after being hidden for at least 30 s', async () => {
    render(<SettingsFocusRefresh />)
    await setVisibility('hidden')
    await act(async () => { await vi.advanceTimersByTimeAsync(FOCUS_REFRESH_MIN_HIDDEN_MS) })
    await setVisibility('visible')
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('does not refresh when the tab was hidden for less than 30 s', async () => {
    render(<SettingsFocusRefresh />)
    await setVisibility('hidden')
    await act(async () => { await vi.advanceTimersByTimeAsync(FOCUS_REFRESH_MIN_HIDDEN_MS - 1000) })
    await setVisibility('visible')
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a second return without another hide does not refresh again', async () => {
    render(<SettingsFocusRefresh />)
    await setVisibility('hidden')
    await act(async () => { await vi.advanceTimersByTimeAsync(FOCUS_REFRESH_MIN_HIDDEN_MS) })
    await setVisibility('visible')
    await setVisibility('visible')
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('offline: nothing happens, no refresh and no toast', async () => {
    render(<SettingsFocusRefresh />)
    await setVisibility('hidden')
    await act(async () => { await vi.advanceTimersByTimeAsync(FOCUS_REFRESH_MIN_HIDDEN_MS) })
    onLine = false
    await setVisibility('visible')
    expect(refresh).not.toHaveBeenCalled()
    expect(toastError).not.toHaveBeenCalled()
  })

  it('server unreachable (ping fails): nothing happens, no toast', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    render(<SettingsFocusRefresh />)
    await setVisibility('hidden')
    await act(async () => { await vi.advanceTimersByTimeAsync(FOCUS_REFRESH_MIN_HIDDEN_MS) })
    await setVisibility('visible')
    expect(refresh).not.toHaveBeenCalled()
    expect(toastError).not.toHaveBeenCalled()
  })

  it('stops listening on unmount', async () => {
    const { unmount } = render(<SettingsFocusRefresh />)
    await setVisibility('hidden')
    unmount()
    await act(async () => { await vi.advanceTimersByTimeAsync(FOCUS_REFRESH_MIN_HIDDEN_MS) })
    await setVisibility('visible')
    expect(refresh).not.toHaveBeenCalled()
  })
})
