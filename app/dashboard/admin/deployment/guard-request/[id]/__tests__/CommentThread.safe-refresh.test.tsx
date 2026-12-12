// @vitest-environment jsdom
// h34: posting a comment repaints through useSafeRefresh, never a bare router.refresh(): ok -> one refresh through the ping probe; ok with the
// server unreachable -> no router.refresh, the connection-lost toast; a returned error -> its text, no refresh; a rejected post -> the FIXED text
// (never the caught text) + an action.rejected breadcrumb + one refresh.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { expectNotRefreshed, expectRefreshed, resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { OFFLINE_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { SIGNED_OUT_BODY, SIGNED_OUT_DIGEST, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
const postComment = vi.fn()
vi.mock('../../actions', () => ({ postComment: (...a: unknown[]) => postComment(...a) }))

import CommentThread from '../CommentThread'

const FIXED = 'Post comment failed — check your connection and try again. It may already be posted.'
let ping: ReturnType<typeof stubPing>
beforeEach(() => { refresh.mockReset(); postComment.mockReset(); ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks(); vi.unstubAllGlobals() })

function post() {
  const { container } = render(<CommentThread requestId="req-1" comments={[]} canPost nowMs={Date.parse('2026-09-27T09:05:00Z')} />)
  fireEvent.change(container.querySelector('textarea, input[type="text"]') as HTMLElement, { target: { value: 'hello' } })
  fireEvent.submit(container.querySelector('form') as HTMLFormElement)
}

describe('CommentThread safe refresh', () => {
  it('ok: refreshes once through the probe', async () => {
    postComment.mockResolvedValue({ ok: true })
    post()
    await expectRefreshed(refresh, 1)
    expect(ping.pings()).toBeGreaterThan(0)
  })

  it('ok with the server unreachable: no router.refresh, the connection-lost toast shows', async () => {
    ping.setReachable(false)
    postComment.mockResolvedValue({ ok: true })
    post()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await expectNotRefreshed(refresh)
  })

  it('a returned error shows its text and does not refresh', async () => {
    postComment.mockResolvedValue({ ok: false, error: 'Request is closed' })
    post()
    expect(await screen.findByText('Request is closed')).toBeTruthy()
    await expectNotRefreshed(refresh)
  })

  it('a rejected post shows the fixed text (never the caught text), records the breadcrumb and refreshes once', async () => {
    postComment.mockRejectedValue(new Error('secret db detail'))
    post()
    expect(await screen.findByText(FIXED)).toBeTruthy()
    expect(screen.queryByText(/secret db detail/)).toBeNull()
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'guard-request:post-comment')
    await expectRefreshed(refresh, 1)
    await settleProbes()
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})

describe('CommentThread: owed refreshes and signed-out', () => {
  it('rejection -> unreachable -> a returned error: the owed refresh runs once', async () => {
    ping.setReachable(false)
    postComment.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    render(<CommentThread requestId="req-1" comments={[]} canPost nowMs={Date.parse('2026-09-27T09:05:00Z')} />)
    const input = document.querySelector('textarea, input[type="text"]') as HTMLElement
    fireEvent.change(input, { target: { value: 'hello' } })
    fireEvent.submit(document.querySelector('form') as HTMLFormElement)
    expect(await screen.findByText(FIXED)).toBeTruthy()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    ping.setReachable(true)
    postComment.mockResolvedValueOnce({ ok: false, error: 'Request is closed' })
    fireEvent.submit(document.querySelector('form') as HTMLFormElement)
    expect(await screen.findByText('Request is closed')).toBeTruthy()
    await expectRefreshed(refresh, 1)
  })

  it.each([
    ['the middleware 401 text', () => new Error(SIGNED_OUT_BODY)],
    ['a signed-out digest', () => Object.assign(new Error('Signed out.'), { digest: SIGNED_OUT_DIGEST })],
  ])('signed out (%s): the signed-out note, the typed comment stays, no probe, no refresh', async (_n, make) => {
    postComment.mockRejectedValue(make())
    post()
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeTruthy()
    expect((document.querySelector('textarea, input[type="text"]') as HTMLInputElement).value).toBe('hello')
    await expectNotRefreshed(refresh)
    expect(ping.pings()).toBe(0)
  })
})
