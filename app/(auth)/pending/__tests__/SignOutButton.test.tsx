/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expectAt4Cleared, seedAt4 } from '@/lib/offline/__tests__/helpers/sign-out-at4'

const s = vi.hoisted(() => ({
  signOutAction: null as unknown as ReturnType<typeof vi.fn<() => Promise<void>>>,
  gate: null as null | Promise<boolean>,
}))
s.signOutAction = vi.fn(async () => {})
vi.mock('@/app/(auth)/signout-action', () => ({ signOutAction: () => s.signOutAction() }))
vi.mock('@/lib/offline/local-session', () => ({ localSessionUser: () => ({ kind: 'user', id: 'A' }) }))
const reset = vi.hoisted(() => vi.fn())
vi.mock('@/components/reports/ai-grammar/filing-fetch', () => ({ resetFilingKindsCache: reset }))

import { SIGNED_OUT_BODY } from '@/lib/auth/signed-out'
import SignOutButton from '../SignOutButton'
import { isSignedOutLatched, resetSignedOutLatchForTests } from '@/lib/offline/notices'

beforeEach(async () => {
  s.signOutAction.mockReset()
  s.signOutAction.mockResolvedValue(undefined)
  reset.mockClear()
  s.gate = null
  vi.stubGlobal('caches', { delete: () => s.gate ?? Promise.resolve(true) })
  await seedAt4('A')
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetSignedOutLatchForTests() })

describe('SignOutButton', () => {
  it('identity, shells, resource records gone; queue items and drafts untouched', async () => {
    render(<SignOutButton />)
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(s.signOutAction).toHaveBeenCalledTimes(1))
    await expectAt4Cleared('A')
    expect(reset).toHaveBeenCalledTimes(1)
  })

  it('submission is deferred until beforeSignOut settles and then goes ahead exactly once', async () => {
    let release!: (v: boolean) => void
    s.gate = new Promise<boolean>((r) => { release = r })
    render(<SignOutButton />)
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await new Promise((r) => setTimeout(r, 30))
    expect(s.signOutAction).not.toHaveBeenCalled()
    release(true)
    await waitFor(() => expect(s.signOutAction).toHaveBeenCalledTimes(1))
    await new Promise((r) => setTimeout(r, 30))
    expect(s.signOutAction).toHaveBeenCalledTimes(1)
  })

  it('sign-out proceeds when the clear never settles (500 ms cap)', async () => {
    s.gate = new Promise<boolean>(() => {})
    render(<SignOutButton />)
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(s.signOutAction).toHaveBeenCalledTimes(1), { timeout: 2000 })
  })

  it('sign-out action rejects -> latch released', async () => {
    s.signOutAction.mockRejectedValue(new Error('lie-fi'))
    // The failure is rethrown at render; React reports it to the console, silence it here.
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    class Boundary extends (await import('react')).Component<{ children: React.ReactNode }, { failed: boolean }> {
      state = { failed: false }
      static getDerivedStateFromError() { return { failed: true } }
      render() { return this.state.failed ? <p>failed</p> : this.props.children }
    }
    render(<Boundary><SignOutButton /></Boundary>)
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(s.signOutAction).toHaveBeenCalledTimes(1))
    await screen.findByText('failed')
    expect(isSignedOutLatched({ kind: 'user', id: 'A' })).toBe(false)
    err.mockRestore()
  })

  it('normal sign-out (rejects with the real redirect(/login) error) -> no hard navigation, rethrown for the redirect boundary, latch released as before', async () => {
    const assign = vi.fn()
    vi.stubGlobal('location', { assign })
    s.signOutAction.mockRejectedValue(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;push;/login;307;' }))
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    class Boundary extends (await import('react')).Component<{ children: React.ReactNode }, { failed: boolean }> {
      state = { failed: false }
      static getDerivedStateFromError() { return { failed: true } }
      render() { return this.state.failed ? <p>redirect seen</p> : this.props.children }
    }
    render(<Boundary><SignOutButton /></Boundary>)
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await screen.findByText('redirect seen')
    expect(assign).not.toHaveBeenCalled()
    expect(isSignedOutLatched({ kind: 'user', id: 'A' })).toBe(false)
    err.mockRestore()
  })

  it('session already gone (signed-out rejection) -> goes to /login, no error screen, latch kept', async () => {
    const assign = vi.fn()
    vi.stubGlobal('location', { assign })
    s.signOutAction.mockRejectedValue(new Error(SIGNED_OUT_BODY))
    render(<SignOutButton />)
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(assign).toHaveBeenCalledExactlyOnceWith('/login'))
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy()
    expect(isSignedOutLatched({ kind: 'user', id: 'A' })).toBe(true)
  })
})
