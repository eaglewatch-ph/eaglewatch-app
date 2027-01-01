import { describe, it, expect } from 'vitest'
import { LOGIN_NOT_ACTIVE_BODY, TRAINING_LOCK_BODY } from '../account-gate'
import { SIGNED_OUT_BODY, SIGNED_OUT_DIGEST, isSignedOut, isSignedOutRejection, throwSignedOut } from '../signed-out'

function withDigest(digest: string): Error {
  return Object.assign(new Error('x'), { digest })
}

describe('throwSignedOut', () => {
  it('throws an Error carrying the signed-out digest', () => {
    let caught: unknown
    try { throwSignedOut() } catch (e) { caught = e }
    expect(caught).toBeInstanceOf(Error)
    expect((caught as { digest?: string }).digest).toBe(SIGNED_OUT_DIGEST)
    expect(isSignedOutRejection(caught)).toBe(true)
  })
})

describe('isSignedOutRejection', () => {
  it('accepts the digest (the production shape: message redacted)', () => {
    expect(isSignedOutRejection(withDigest(SIGNED_OUT_DIGEST))).toBe(true)
  })
  it('accepts the middleware text/plain body, which the reducer turns into Error(body)', () => {
    expect(isSignedOutRejection(new Error(SIGNED_OUT_BODY))).toBe(true)
  })
  it('accepts a legacy redirect to /login, with or without a query', () => {
    expect(isSignedOutRejection(withDigest('NEXT_REDIRECT;replace;/login;307;'))).toBe(true)
    expect(isSignedOutRejection(withDigest('NEXT_REDIRECT;push;/login?next=%2Fdashboard;307;'))).toBe(true)
  })
  it('rejects a save redirect, other errors and non-errors', () => {
    expect(isSignedOutRejection(withDigest('NEXT_REDIRECT;replace;/dashboard/reports;307;'))).toBe(false)
    expect(isSignedOutRejection(withDigest('NEXT_REDIRECT;replace;//evil.test/login;307;'))).toBe(false)
    expect(isSignedOutRejection(new Error('boom'))).toBe(false)
    expect(isSignedOutRejection(new TypeError('Failed to fetch'))).toBe(false)
    expect(isSignedOutRejection(null)).toBe(false)
    expect(isSignedOutRejection('You are signed out.')).toBe(false)
  })
})

// #724: the two questions differ. A screen that skips its re-read asks "was this call turned away before anything ran?"
// (or the open form is lost to the gate's page); one that says "You are signed out" asks only about the session.
describe('isSignedOutRejection and isSignedOut', () => {
  it('an account-gate answer is turned away, but is not signed out', () => {
    for (const body of [LOGIN_NOT_ACTIVE_BODY, TRAINING_LOCK_BODY]) {
      expect(isSignedOutRejection(new Error(body))).toBe(true)
      expect(isSignedOut(new Error(body))).toBe(false)
    }
  })
  it('no signed-in user is both', () => {
    for (const e of [new Error(SIGNED_OUT_BODY), withDigest(SIGNED_OUT_DIGEST)]) {
      expect(isSignedOutRejection(e)).toBe(true)
      expect(isSignedOut(e)).toBe(true)
    }
  })
})
