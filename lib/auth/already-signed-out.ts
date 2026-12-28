'use client'
// lib/auth/already-signed-out.ts
//
// A sign-out control that finds the session already gone (expired, revoked, signed out in another tab) gets the
// middleware's 401 back as a signed-out rejection (lib/auth/signed-out.ts) instead of signOutAction's redirect('/login').
// That is NOT a failed sign-out: the user is signed out, so every caller sends them to /login the way the success path does.
// A HARD navigation, not router.push: the page's client state belongs to the session that just ended.
//
// A SUCCESSFUL signOutAction is different: it ends in redirect('/login'), and Next's client reducer rejects the action
// promise with that redirect error (digest NEXT_REDIRECT;push;/login;307;) while it navigates by itself. isSignedOutRejection
// also matches that digest, so it is excluded here: no hard navigation on top of Next's own, and the caller's existing
// handling of the rejection (release the latch, rethrow so the redirect boundary sees it) is left exactly as it was.
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { isLoginRedirect } from '@/lib/http/redirect-digest'

/**
 * If `err` is the "session already gone" rejection (the middleware's 401 text or the EW_SIGNED_OUT digest), hard-navigate
 * to /login and return true. Otherwise return false and do nothing: that includes a redirect('/login') error, which is
 * the normal success of signOutAction and is already being navigated by Next. `next` is the return path the sign-out
 * form carried, kept so this way out ends on the same /login as the success path (the login page sanitizes it).
 */
export function leaveIfAlreadySignedOut(err: unknown, next?: string): boolean {
  if (isLoginRedirect(err) || !isSignedOutRejection(err)) return false
  window.location.assign(next ? `/login?next=${encodeURIComponent(next)}` : '/login')
  return true
}
