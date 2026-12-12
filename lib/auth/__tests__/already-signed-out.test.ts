/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { leaveIfAlreadySignedOut } from '../already-signed-out'
import { SIGNED_OUT_BODY, SIGNED_OUT_DIGEST } from '../signed-out'

afterEach(() => vi.unstubAllGlobals())

describe('leaveIfAlreadySignedOut', () => {
  it.each([
    ['the middleware 401 text', new Error(SIGNED_OUT_BODY)],
    ['an action-thrown signed-out digest', Object.assign(new Error('x'), { digest: SIGNED_OUT_DIGEST })],
  ])('%s: hard-navigates to /login and returns true', (_n, err) => {
    const assign = vi.fn()
    vi.stubGlobal('location', { assign })
    expect(leaveIfAlreadySignedOut(err)).toBe(true)
    expect(assign).toHaveBeenCalledExactlyOnceWith('/login')
  })

  it('the REAL redirect error a successful signOutAction rejects with: no hard navigation, returns false', () => {
    // Next's reducer rejects the action promise with this (digest NEXT_REDIRECT;push;/login;307;) while it navigates itself.
    const assign = vi.fn()
    vi.stubGlobal('location', { assign })
    const redirectError = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;push;/login;307;' })
    expect(leaveIfAlreadySignedOut(redirectError)).toBe(false)
    expect(assign).not.toHaveBeenCalled()
  })

  it('any other error: no navigation, returns false', () => {
    const assign = vi.fn()
    vi.stubGlobal('location', { assign })
    expect(leaveIfAlreadySignedOut(new Error('lie-fi'))).toBe(false)
    expect(assign).not.toHaveBeenCalled()
  })
})
