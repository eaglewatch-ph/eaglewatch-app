import { describe, it, expect } from 'vitest'
import { SIGNED_OUT_BODY, SIGNED_OUT_DIGEST, isSignedOutRejection, throwSignedOut } from '../signed-out'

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
