// app/auth/callback/route.ts
import { NextResponse } from 'next/server'
import type { EmailOtpType } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/server'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { consumeTrainingInvite } from '@/lib/training/invite-consume'
import { sanitizeNextPath } from '@/lib/safe-redirect'
import { LOGIN_NEXT_COOKIE, LOGIN_NEXT_COOKIE_PATH, readLoginNextCookie } from '@/lib/auth/login-next-cookie'

// authz-ok: public-by-design — Supabase auth callback: it IS the sign-in. Authority comes from the one-time OAuth code (exchangeCodeForSession) or
//   email OTP token hash (verifyOtp); a failed exchange redirects to /login and is audit-logged. `next` is confined to a same-origin /dashboard path (sanitizeNextPath).
export async function GET(request: Request) {
  const { searchParams, origin } = new URL(request.url)
  const code = searchParams.get('code')
  const tokenHash = searchParams.get('token_hash')
  const type = searchParams.get('type') as EmailOtpType | null
  const invite = searchParams.get('invite')
  // `next`: the query (email/OTP flows) first, else the cookie the login button left for a Google sign-in (#3368).
  const safeNext = sanitizeNextPath(searchParams.get('next')) ?? sanitizeNextPath(readLoginNextCookie(request.headers.get('cookie'))) ?? '/dashboard'
  // Always spent, success or failure: it must not steer a later sign-in.
  const done = (to: string) => {
    const res = NextResponse.redirect(to)
    res.cookies.set(LOGIN_NEXT_COOKIE, '', { path: LOGIN_NEXT_COOKIE_PATH, maxAge: 0 })
    return res
  }

  const supabase = await createClient()
  let signedIn = false

  if (code) {
    const { error } = await supabase.auth.exchangeCodeForSession(code)
    signedIn = !error
    if (error) {
      await logAuditEvent({ action: AUDIT_ACTIONS.staff.signin.failure, metadata: { reason: error.message ?? 'exchange_failed' }, request })
    }
  } else if (tokenHash && type) {
    const { error } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type })
    signedIn = !error
    if (error) {
      await logAuditEvent({ action: AUDIT_ACTIONS.staff.signin.failure, metadata: { reason: error.message ?? 'verify_failed' }, request })
    }
  } else {
    await logAuditEvent({ action: AUDIT_ACTIONS.staff.signin.failure, metadata: { reason: 'no_code' }, request })
  }

  if (signedIn) {
    await logAuditEvent({ action: AUDIT_ACTIONS.staff.signin.success, resourceType: 'auth', request })
    if (invite) {
      // R5-B1: a self sign-up login is signed in but not linked: the code page says why (fixed text, no database text)
      const consumed = await consumeTrainingInvite(invite).catch(() => null)
      if (consumed === 'account_exists') {
        return done(`${origin}/auth/training-code?invite=${encodeURIComponent(invite)}&state=account_exists`)
      }
    }
    return done(`${origin}${safeNext}`)
  }

  // Keep the destination on the retry link: the login page hands it to the next attempt's cookie (omitted for the /dashboard default).
  return done(`${origin}/login?error=auth_failed${safeNext === '/dashboard' ? '' : `&next=${encodeURIComponent(safeNext)}`}`)
}
