/**
 * @vitest-environment jsdom
 */
// lib/ui/__tests__/safe-refresh.toaster.test.tsx
// Real sonner (no toast mock). Sonner closes a toast when its action button is clicked unless the handler calls event.preventDefault()
// (node_modules/sonner/dist/index.mjs, the action button), so a Retry that fails again made the toast vanish (Codex R1-B2). Mocked sonner cannot see that.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Toaster, toast } from 'sonner'

const refresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))

import { OFFLINE_TOAST_TEXT, useSafeRefresh } from '../safe-refresh'

const fetchMock = vi.fn()

function Harness() {
  const safeRefresh = useSafeRefresh()
  return <button type="button" onClick={() => { void safeRefresh() }}>go</button>
}

beforeAll(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as never
})
afterEach(async () => {
  toast.dismiss()
  await waitFor(() => expect(document.querySelectorAll('[data-sonner-toast]')).toHaveLength(0), { timeout: 3000 })
  cleanup(); vi.unstubAllGlobals(); refresh.mockReset(); fetchMock.mockReset()
})
// A dismissed toast leaves the store through a 200 ms timer; one still pending when the file ends fires after jsdom is torn down (#1489).
afterAll(async () => { await new Promise((resolve) => setTimeout(resolve, 300)) })

describe('useSafeRefresh with the real Toaster', () => {
  it('Retry that fails again leaves the toast (and its Retry button) on screen', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    render(<><Harness /><Toaster /></>)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'go' })) })
    expect(await screen.findByText(OFFLINE_TOAST_TEXT)).toBeTruthy()
    const retry = await screen.findByRole('button', { name: 'Retry' })
    await act(async () => { fireEvent.click(retry) })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    // sonner removes a closed toast ~200 ms later: wait past that, then it must still be there.
    await act(async () => { await new Promise((r) => setTimeout(r, 400)) })
    expect(screen.getByText(OFFLINE_TOAST_TEXT)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(document.querySelectorAll('[data-sonner-toast]')).toHaveLength(1)
    expect(document.querySelector(`[data-close-button]`)).toBeTruthy()
  })

  it('Retry that succeeds refreshes and closes the toast', async () => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    fetchMock.mockResolvedValue({ ok: true, status: 204 })
    render(<><Harness /><Toaster /></>)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'go' })) })
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Retry' })) })
    expect(refresh).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByText(OFFLINE_TOAST_TEXT)).toBeNull(), { timeout: 3000 })
  })
})
