import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { renderToString } from 'react-dom/server'

const s = vi.hoisted(() => ({
  gate: null as null | Promise<boolean>,
  online: true,
  pending: 0,
  loaded: true,
  fresh: 0,
  signOutAction: null as unknown as ReturnType<typeof vi.fn<(data?: FormData) => Promise<void>>>,
}))
s.signOutAction = vi.fn(async () => {})

vi.mock('@/lib/offline/local-session', () => ({ localSessionUser: () => ({ kind: 'user', id: 'u1' }) }))
vi.mock('@/app/(auth)/signout-action', () => ({ signOutAction: (data?: FormData) => s.signOutAction(data) }))
const resetFilingKindsCache = vi.hoisted(() => vi.fn())
vi.mock('@/components/reports/ai-grammar/filing-fetch', () => ({ resetFilingKindsCache }))
vi.mock('@/lib/offline/use-online-status', () => ({ useOnlineStatus: () => s.online }))
vi.mock('@/lib/offline/use-queue-pending', () => ({
  useQueuePending: (opts: { userId?: string }) => {
    if (opts?.userId !== 'u1') throw new Error('must pass the signed-in userId')
    return { pending: s.pending, sending: false, loaded: s.loaded }
  },
  countWaiting: async (userId?: string) => {
    if (userId !== 'u1') throw new Error('must pass the signed-in userId')
    return s.fresh
  },
}))

import SignOutMenuItem from '../SignOutMenuItem'
import { SIGNED_OUT_BODY } from '@/lib/auth/signed-out'
import { ACCESSIBILITY_DUE_BODY, LOGIN_NOT_ACTIVE_BODY } from '@/lib/auth/account-gate'
import { expectAt4Cleared, seedAt4 } from '@/lib/offline/__tests__/helpers/sign-out-at4'
import { isSignedOutLatched, resetSignedOutLatchForTests, subscribeNotices } from '@/lib/offline/notices'

beforeEach(() => {
  Object.assign(s, { online: true, pending: 0, loaded: true, fresh: 0, gate: null }); s.signOutAction.mockReset(); s.signOutAction.mockResolvedValue(undefined); resetFilingKindsCache.mockClear()
  vi.stubGlobal('caches', { delete: () => s.gate ?? Promise.resolve(true) })
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetSignedOutLatchForTests() })

const btn = (name: string | RegExp) => screen.getByRole('button', { name })

describe('SignOutMenuItem', () => {
  it('server HTML (online, count not loaded) is already a real sign-out form (works before hydration)', () => {
    s.loaded = false
    const html = renderToString(<SignOutMenuItem userId="u1" />)
    expect(html).toContain('<form')
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*>(?:<svg.*?<\/svg>)?Sign out<\/button>/)
  })

  // Catches (#397): the hydrated submit dropping `next`, so the next sign-in skips the "Is this you?" check.
  it('the hydrated submit and the server HTML both carry next; an already-gone session keeps it too', async () => {
    const next = '/dashboard/moved?to=%2Fdashboard&who=0123456789abcdef'
    expect(renderToString(<SignOutMenuItem userId="u1" next={next} />)).toMatch(/<input type="hidden" name="next"/)
    const assign = vi.fn()
    vi.stubGlobal('location', { assign })
    s.signOutAction.mockRejectedValue(new Error(SIGNED_OUT_BODY))
    render(<SignOutMenuItem userId="u1" next={next} />)
    fireEvent.click(btn('Sign out'))
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith(`/login?next=${encodeURIComponent(next)}`))
    expect(s.signOutAction.mock.calls[0][0]?.get('next')).toBe(next)
  })

  it('the offline label is gray-500 (contrast), not gray-400', () => {
    s.online = false
    render(<SignOutMenuItem userId="u1" />)
    const b = btn("Offline — can't sign out")
    expect(b.className).toContain('text-gray-500')
    expect(b.className).not.toContain('text-gray-400')
  })

  it('signs out straight away when online with nothing waiting', async () => {
    render(<SignOutMenuItem userId="u1" />)
    fireEvent.click(btn('Sign out'))
    await waitFor(() => expect(s.signOutAction).toHaveBeenCalledTimes(1))
  })

  // MUTATION: drop `onSubmit={() => resetFilingKindsCache()}` from the form -> red (the next account on this tab would read the previous account's AI-wording switch).
  it('a sign-out that goes ahead drops the AI wording switch cache; the confirm step alone does not', async () => {
    s.pending = 1
    render(<SignOutMenuItem userId="u1" />)
    fireEvent.click(btn('Sign out'))                                   // swaps to the confirmation: no submit yet
    expect(resetFilingKindsCache).not.toHaveBeenCalled()
    fireEvent.click(btn('Sign out anyway'))
    await waitFor(() => expect(s.signOutAction).toHaveBeenCalledTimes(1))
    expect(resetFilingKindsCache).toHaveBeenCalledTimes(1)
  })

  // MUTATION: same revert -> red.
  it('signs out with nothing waiting: the AI wording switch cache is dropped', async () => {
    render(<SignOutMenuItem userId="u1" />)
    fireEvent.click(btn('Sign out'))
    await waitFor(() => expect(s.signOutAction).toHaveBeenCalledTimes(1))
    expect(resetFilingKindsCache).toHaveBeenCalledTimes(1)
  })

  it('is blocked and says why when offline (still focusable)', () => {
    s.online = false
    render(<SignOutMenuItem userId="u1" />)
    const b = btn("Offline — can't sign out")
    expect(b.getAttribute('aria-disabled')).toBe('true')
    expect(b.hasAttribute('disabled')).toBe(false)
    fireEvent.click(b)
    expect(s.signOutAction).not.toHaveBeenCalled()
  })

  it('asks first when reports are waiting; both buttons carry the explanation; Cancel refocuses Sign out', () => {
    s.pending = 2
    render(<SignOutMenuItem userId="u1" />)
    fireEvent.click(btn('Sign out'))
    expect(s.signOutAction).not.toHaveBeenCalled()
    const note = screen.getByText(/You have 2 reports waiting to send/)
    const cancel = btn('Cancel')
    expect(document.activeElement).toBe(cancel)
    expect(cancel.getAttribute('aria-describedby')).toBe(note.id)
    expect(btn('Sign out anyway').getAttribute('aria-describedby')).toBe(note.id)
    fireEvent.click(cancel)
    expect(document.activeElement).toBe(btn('Sign out'))
  })

  it('"Sign out anyway" submits', async () => {
    s.pending = 1
    render(<SignOutMenuItem userId="u1" />)
    fireEvent.click(btn('Sign out'))
    expect(screen.getByText(/You have 1 report waiting to send/)).toBeTruthy()
    fireEvent.click(btn('Sign out anyway'))
    await waitFor(() => expect(s.signOutAction).toHaveBeenCalledTimes(1))
  })

  it('before the count loads, re-reads the queue: waiting reports → asks', async () => {
    s.loaded = false; s.fresh = 3
    render(<SignOutMenuItem userId="u1" />)
    fireEvent.click(btn('Sign out'))
    expect(await screen.findByText(/You have 3 reports waiting to send/)).toBeTruthy()
    expect(s.signOutAction).not.toHaveBeenCalled()
  })

  it('before the count loads, re-reads the queue: nothing waiting → submits', async () => {
    s.loaded = false; s.fresh = 0
    render(<SignOutMenuItem userId="u1" />)
    fireEvent.click(btn('Sign out'))
    await waitFor(() => expect(s.signOutAction).toHaveBeenCalledTimes(1))
  })

  it('drops the confirmation and refocuses Sign out when the reports finish sending', () => {
    s.pending = 1
    const { rerender } = render(<SignOutMenuItem userId="u1" />)
    fireEvent.click(btn('Sign out'))
    s.pending = 0
    rerender(<SignOutMenuItem userId="u1" />)
    expect(screen.queryByText(/waiting to send/)).toBeNull()
    expect(document.activeElement).toBe(btn('Sign out'))
  })

  it('going offline mid-confirmation blocks everything and keeps focus on the item', () => {
    s.pending = 1
    const { rerender } = render(<SignOutMenuItem userId="u1" />)
    fireEvent.click(btn('Sign out'))
    s.online = false
    rerender(<SignOutMenuItem userId="u1" />)
    expect(screen.queryByRole('button', { name: 'Sign out anyway' })).toBeNull()
    expect(document.activeElement).toBe(btn("Offline — can't sign out"))
  })

  it('identity, shells, resource records gone; queue items and drafts untouched', async () => {
    await seedAt4('u1')
    render(<SignOutMenuItem userId="u1" />)
    fireEvent.click(btn('Sign out'))
    await waitFor(() => expect(s.signOutAction).toHaveBeenCalledTimes(1))
    await expectAt4Cleared('u1')
  })

  it('submission is deferred until beforeSignOut settles and then goes ahead exactly once', async () => {
    let release!: (v: boolean) => void
    s.gate = new Promise<boolean>((r) => { release = r })
    render(<SignOutMenuItem userId="u1" />)
    fireEvent.click(btn('Sign out'))
    await new Promise((r) => setTimeout(r, 30))
    expect(s.signOutAction).not.toHaveBeenCalled()
    release(true)
    await waitFor(() => expect(s.signOutAction).toHaveBeenCalledTimes(1))
    await new Promise((r) => setTimeout(r, 30))
    expect(s.signOutAction).toHaveBeenCalledTimes(1)
  })

  it('sign-out proceeds when the clear never settles (500 ms cap)', async () => {
    s.gate = new Promise<boolean>(() => {})
    render(<SignOutMenuItem userId="u1" />)
    fireEvent.click(btn('Sign out'))
    await waitFor(() => expect(s.signOutAction).toHaveBeenCalledTimes(1), { timeout: 2000 })
  })

  it('offline: the sign-out control does nothing, no notice sent, nothing latched or cleared', async () => {
    await seedAt4('u1')
    s.online = false
    const heard: unknown[] = []
    const off = subscribeNotices(['signing-out'], (n) => heard.push(n))
    render(<SignOutMenuItem userId="u1" />)
    fireEvent.click(btn("Offline — can't sign out"))
    await new Promise((r) => setTimeout(r, 30))
    off()
    expect(heard).toEqual([])
    expect(isSignedOutLatched({ kind: 'user', id: 'u1' })).toBe(false)
    expect(s.signOutAction).not.toHaveBeenCalled()
    await expect(import('@/lib/offline/idb').then((m) => m.idbGet('meta', 'identity'))).resolves.toBeDefined()
  })

  it('sign-out action rejects -> latch released', async () => {
    s.signOutAction.mockRejectedValue(new Error('lie-fi'))
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const React = await import('react')
    class Boundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
      state = { failed: false }
      static getDerivedStateFromError() { return { failed: true } }
      render() { return this.state.failed ? <p>failed</p> : this.props.children }
    }
    render(<Boundary><SignOutMenuItem userId="u1" /></Boundary>)
    fireEvent.click(btn('Sign out'))
    await screen.findByText('failed')
    expect(isSignedOutLatched({ kind: 'user', id: 'u1' })).toBe(false)
    err.mockRestore()
  })

  it('normal sign-out (rejects with the real redirect(/login) error) -> no hard navigation, rethrown for the redirect boundary, latch released as before', async () => {
    const assign = vi.fn()
    vi.stubGlobal('location', { assign })
    s.signOutAction.mockRejectedValue(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;push;/login;307;' }))
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const React = await import('react')
    class Boundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
      state = { failed: false }
      static getDerivedStateFromError() { return { failed: true } }
      render() { return this.state.failed ? <p>redirect seen</p> : this.props.children }
    }
    render(<Boundary><SignOutMenuItem userId="u1" /></Boundary>)
    fireEvent.click(btn('Sign out'))
    await screen.findByText('redirect seen')
    expect(assign).not.toHaveBeenCalled()
    expect(isSignedOutLatched({ kind: 'user', id: 'u1' })).toBe(false)
    err.mockRestore()
  })

  it('session already gone (signed-out rejection) -> goes to /login, no error screen, latch kept', async () => {
    const assign = vi.fn()
    vi.stubGlobal('location', { assign })
    s.signOutAction.mockRejectedValue(new Error(SIGNED_OUT_BODY))
    render(<SignOutMenuItem userId="u1" />)
    fireEvent.click(btn('Sign out'))
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith('/login'))
    expect(btn('Sign out')).toBeTruthy() // still rendered: nothing was rethrown at render
    expect(isSignedOutLatched({ kind: 'user', id: 'u1' })).toBe(true)
  })

  // Catches (#716): a blocked person who cannot sign out, because the middleware refuses signOutAction like any action.
  it('refused by an account gate -> signs out through /auth/signout and goes to /login with next', async () => {
    const assign = vi.fn()
    vi.stubGlobal('location', { assign })
    const post = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', post)
    s.signOutAction.mockRejectedValue(new Error(ACCESSIBILITY_DUE_BODY))
    render(<SignOutMenuItem userId="u1" next="/dashboard/settings" />)
    fireEvent.click(btn('Sign out'))
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith('/login?next=%2Fdashboard%2Fsettings'))
    expect(post).toHaveBeenCalledExactlyOnceWith('/auth/signout', { method: 'POST' })
    expect(isSignedOutLatched({ kind: 'user', id: 'u1' })).toBe(true)
  })

  // Catches: a failed fallback read as signed out, or leaving the latch set with no failure on screen.
  it.each([
    ['answers 500', async () => new Response(null, { status: 500 })],
    ['cannot be reached', async () => { throw new TypeError('Failed to fetch') }],
  ])('refused by an account gate and /auth/signout %s -> latch released, failure shown', async (_label, post) => {
    const assign = vi.fn()
    vi.stubGlobal('location', { assign })
    vi.stubGlobal('fetch', vi.fn(post))
    s.signOutAction.mockRejectedValue(new Error(LOGIN_NOT_ACTIVE_BODY))
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const React = await import('react')
    class Boundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
      state = { failed: false }
      static getDerivedStateFromError() { return { failed: true } }
      render() { return this.state.failed ? <p>failed</p> : this.props.children }
    }
    render(<Boundary><SignOutMenuItem userId="u1" /></Boundary>)
    fireEvent.click(btn('Sign out'))
    await screen.findByText('failed')
    expect(assign).not.toHaveBeenCalled()
    expect(isSignedOutLatched({ kind: 'user', id: 'u1' })).toBe(false)
    err.mockRestore()
  })
})
