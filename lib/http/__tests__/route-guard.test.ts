// lib/ai-grammar/__tests__/route-guard.test.ts
// The NEXT_REDIRECT digest parser the review route uses to tell "signed out"
// (a redirect to /login) from a real permission denial (a redirect elsewhere).
import { describe, it, expect } from 'vitest'
import { isLoginRedirect, redirectUrlFromDigest } from '../route-guard'
import { SIGNED_OUT } from '@/lib/ai-grammar/signed-out'

const err = (digest: unknown) => Object.assign(new Error('NEXT_REDIRECT'), { digest })

describe('redirectUrlFromDigest', () => {
  it('reads the url out of a replace / push digest', () => {
    expect(redirectUrlFromDigest('NEXT_REDIRECT;replace;/login;307;')).toBe('/login')
    expect(redirectUrlFromDigest('NEXT_REDIRECT;push;/dashboard;303;')).toBe('/dashboard')
  })
  it('keeps a query string, and a url that itself contains ";"', () => {
    expect(redirectUrlFromDigest('NEXT_REDIRECT;replace;/login?next=%2Fa;307;')).toBe('/login?next=%2Fa')
    expect(redirectUrlFromDigest('NEXT_REDIRECT;replace;/login;x=1;307;')).toBe('/login;x=1')
  })
  it.each([
    ['not a string', undefined],
    ['empty', ''],
    ['another control-flow code', 'NEXT_NOT_FOUND'],
    ['a not-found fallback', 'NEXT_HTTP_ERROR_FALLBACK;404'],
    ['too few parts', 'NEXT_REDIRECT;replace;/login'],
    ['no trailing semicolon', 'NEXT_REDIRECT;replace;/login;307'],
    ['a non-numeric status', 'NEXT_REDIRECT;replace;/login;abc;'],
    ['an unknown redirect type', 'NEXT_REDIRECT;sideways;/login;307;'],
    ['an empty url', 'NEXT_REDIRECT;replace;;307;'],
    ['a prefix that only starts like it', 'NEXT_REDIRECTED;replace;/login;307;'],
  ])('malformed: %s ⇒ null', (_name, digest) => {
    expect(redirectUrlFromDigest(digest)).toBeNull()
  })
})

describe('isLoginRedirect', () => {
  it('true for a redirect to /login, with or without a query string or hash', () => {
    expect(isLoginRedirect(err('NEXT_REDIRECT;replace;/login;307;'))).toBe(true)
    expect(isLoginRedirect(err('NEXT_REDIRECT;push;/login?next=x;307;'))).toBe(true)
    expect(isLoginRedirect(err('NEXT_REDIRECT;replace;/login#top;307;'))).toBe(true)
  })
  it('false for a redirect anywhere else (a real denial), incl. look-alike paths', () => {
    for (const url of ['/dashboard', '/', '/login-help', '/loginx', '/a/login', '//evil.test/login', 'https://evil.test/login', '/dashboard?next=/login']) {
      expect(isLoginRedirect(err(`NEXT_REDIRECT;replace;${url};307;`))).toBe(false)
    }
  })
  it('false for notFound, the http-error fallback, malformed digests and non-errors', () => {
    expect(isLoginRedirect(err('NEXT_NOT_FOUND'))).toBe(false)
    expect(isLoginRedirect(err('NEXT_HTTP_ERROR_FALLBACK;404'))).toBe(false)
    expect(isLoginRedirect(err('NEXT_REDIRECT;replace;/login'))).toBe(false)
    expect(isLoginRedirect(err(42))).toBe(false)
    expect(isLoginRedirect(new Error('boom'))).toBe(false)
    expect(isLoginRedirect(null)).toBe(false)
    expect(isLoginRedirect('NEXT_REDIRECT;replace;/login;307;')).toBe(false)
  })
})

describe('SIGNED_OUT', () => {
  it('is the one user-facing sentence', () => {
    expect(SIGNED_OUT).toBe('Your session has expired. Reload the page to sign in again.')
  })
})
