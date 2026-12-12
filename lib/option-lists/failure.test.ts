import { describe, it, expect, vi, afterEach } from 'vitest'
import { failureMessage, rethrowNextRedirect } from './failure'

const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
afterEach(() => spy.mockClear())

const GENERIC = 'Couldn’t save — try again.'
const LOG = '[test] action failed'

describe('failureMessage (the shared outer catch)', () => {
  it('rethrows a NEXT_REDIRECT, unlogged', () => {
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
    expect(() => failureMessage(redirect, 'op', GENERIC, LOG)).toThrow(redirect)
    expect(spy).not.toHaveBeenCalled()
  })

  it('passes a Forbidden gate denial through, unlogged', () => {
    expect(failureMessage(new Error('Forbidden: admin role required'), 'op', GENERIC, LOG)).toBe('Forbidden: admin role required')
    expect(spy).not.toHaveBeenCalled()
  })

  it('anything else is the generic copy; the raw error is logged under the caller’s constant message', () => {
    const raw = new Error('connect ECONNREFUSED 10.0.0.5:5432')
    expect(failureMessage(raw, 'op', GENERIC, LOG)).toBe(GENERIC)
    expect(spy).toHaveBeenCalledWith(LOG, { op: 'op', error: raw })
  })

  it('a non-Error throw (null, a string, an object with a non-string message) is generic too', () => {
    expect(failureMessage(null, 'op', GENERIC, LOG)).toBe(GENERIC)
    expect(failureMessage('boom', 'op', GENERIC, LOG)).toBe(GENERIC)
    expect(failureMessage({ message: 42 }, 'op', GENERIC, LOG)).toBe(GENERIC)
  })
})

describe('rethrowNextRedirect', () => {
  it('ignores errors without a NEXT_REDIRECT digest', () => {
    expect(() => rethrowNextRedirect(new Error('x'))).not.toThrow()
    expect(() => rethrowNextRedirect({ digest: 'NEXT_NOT_FOUND' })).not.toThrow()
    expect(() => rethrowNextRedirect(undefined)).not.toThrow()
  })
})
