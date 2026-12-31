// lib/monitoring/ignore-errors.test.ts
//
// Every "should be filtered" case below quotes a real Sentry issue title from
// the ewiapp project (2026-07 triage) verbatim, including the `Type: ` prefix
// Sentry renders. That is the point of this file — the previous auth-lock
// pattern looked plausible but matched nothing the app actually throws.
import { describe, it, expect } from 'vitest'
import { isIgnoredBrowserError } from './ignore-errors'
import { SIGNED_OUT_BODY } from '@/lib/auth/signed-out'
import { ACCESSIBILITY_DUE_BODY, ACCOUNT_UNREAD_BODY, LOGIN_NOT_ACTIVE_BODY, TRAINING_LOCK_BODY } from '@/lib/auth/account-gate'

describe('isIgnoredBrowserError — filters observed noise', () => {
  it.each([
    // EWIAPP-Y — 32 events / 24 users. The message the old pattern missed.
    "AbortError: Lock broken by another request with the 'steal' option.",
    // The other @supabase/auth-js lock variant the old pattern did cover.
    'Lock lock:sb-auth-token was released because another request stole it',
    // EWIAPP-Z — 29 events. Safari / iOS backgrounding mid-request.
    'TypeError: Load failed',
    // EWIAPP-1F — 4 events. Chrome equivalent.
    'TypeError: Failed to fetch',
    // EWIAPP-H — 2 events.
    'TypeError: network error',
    // Firefox equivalent (not yet seen, same class).
    'TypeError: NetworkError when attempting to fetch resource.',
    // Extension/translation DOM race.
    "TypeError: Cannot read properties of null (reading 'removeChild')",
  ])('filters %j', (message) => {
    expect(isIgnoredBrowserError(message)).toBe(true)
  })

  it('matches the bare message form as well as the "Type: value" form', () => {
    // Sentry tests both; the anchored network patterns must handle each.
    expect(isIgnoredBrowserError('Load failed')).toBe(true)
    expect(isIgnoredBrowserError('Failed to fetch')).toBe(true)
    expect(isIgnoredBrowserError('network error')).toBe(true)
  })
})

describe('isIgnoredBrowserError — signed-out rejection (#2034)', () => {
  it('filters the middleware 401 text, pinned to SIGNED_OUT_BODY', () => {
    expect(isIgnoredBrowserError(SIGNED_OUT_BODY)).toBe(true)
    expect(isIgnoredBrowserError(`Error: ${SIGNED_OUT_BODY}`)).toBe(true)
  })
  it('does not swallow a longer message that merely contains it', () => {
    expect(isIgnoredBrowserError(`Error: ${SIGNED_OUT_BODY} Then something else broke.`)).toBe(false)
  })
})

// #716: expected answers to a blocked account's send; each would otherwise fill the inbox on every retry.
describe('isIgnoredBrowserError — account-gate rejections (#716)', () => {
  it.each([ACCESSIBILITY_DUE_BODY, LOGIN_NOT_ACTIVE_BODY, TRAINING_LOCK_BODY, ACCOUNT_UNREAD_BODY])(
    'filters %j, and not a longer message that contains it',
    (body) => {
      expect(isIgnoredBrowserError(body)).toBe(true)
      expect(isIgnoredBrowserError(`Error: ${body}`)).toBe(true)
      expect(isIgnoredBrowserError(`Error: ${body} Then something else broke.`)).toBe(false)
    },
  )
})

describe('isIgnoredBrowserError — keeps real signal', () => {
  it.each([
    // EWIAPP-C. ChunkErrorReloader auto-recovers the common case, but a
    // RECURRING one means a genuinely broken deploy — must stay reportable.
    'Error: Failed to load chunk /_next/static/chunks/512984c3b3883ff0.js from module 964893',
    // Near-miss on the anchored `Failed to fetch` pattern: this is a stale
    // dynamic import (a chunk error), not a backgrounded phone.
    'TypeError: Failed to fetch dynamically imported module: https://ewiapp.eaglewatch.ph/_next/static/chunks/x.js',
    // EWIAPP-D — the stale Server Action case #718 added a notice for.
    'Error: An unexpected response was received from the server.',
    // Real server/database faults.
    'Error: canceling statement due to statement timeout',
    'Error: Forbidden: supervisor or admin role required',
    // A genuine app bug that merely mentions a filtered word.
    'TypeError: Cannot read properties of undefined (reading "detachment_id")',
    'Error: Failed to fetch the roster for detachment 42',
  ])('keeps %j', (message) => {
    expect(isIgnoredBrowserError(message)).toBe(false)
  })
})
