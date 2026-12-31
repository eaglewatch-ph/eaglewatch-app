import { NextResponse, type NextRequest } from 'next/server'
import { updateSession, type UpdateSessionResult } from '@/lib/supabase/middleware'
import { gate } from '@/lib/rate-limit/wrap'
import { getClientIp } from '@/lib/rate-limit/ip'
import { tooManyRequests } from '@/lib/rate-limit/response'
import type { Profile } from '@/types/auth'
import { isAdminRole } from '@/lib/roles'
import { AUTH_COOKIE_NAME, checkSessionLive } from '@/lib/supabase/live-session'
import { GUIDE_OFFLINE_ROUTE } from '@/lib/guard-guide/paths'
import { sanitizeNextPath } from '@/lib/safe-redirect'
import { isMovedCheck, MOVED_PATH } from '@/lib/moved-address'
import { SIGNED_OUT_BODY } from '@/lib/auth/signed-out'
import {
  ACCESSIBILITY_DUE_BODY, ACCOUNT_UNREAD_BODY, LOGIN_NOT_ACTIVE_BODY, TRAINING_LOCK_BODY, type AccountGateBody,
} from '@/lib/auth/account-gate'
import { isStaging, stagingConfigProblem } from '@/lib/staging/flag'
import { stagingAccessDecision } from '@/lib/staging/allowlist'
import { stagingMaintenanceOn } from '@/lib/staging/maintenance'
import { isStagingExemptPath, STAGING_DENIED_PATH, STAGING_REASON_MAINTENANCE } from '@/lib/staging/gate'
import {
  evaluateGate, toGateInputs, isDutySafePath, encodeGate, type GateInputsRow,
} from '@/lib/training/gate'
import { evaluateRetroGate, toRetroInputs, encodeRetro } from '@/lib/training/retro-gate'
import {
  GATE_COOKIE_NAME, GATE_COOKIE_TTL_SECONDS, signGateCookie, verifyGateCookie,
  type GateVerdict,
} from '@/lib/training/gate-cookie'
import {
  PROFILE_COOKIE_NAME, PROFILE_COOKIE_TTL_SECONDS, signProfileCookie, verifyProfileCookie,
} from '@/lib/auth/profile-cookie'

/**
 * What the matcher's first entry leaves out (static assets, PWA files, /offline, images outside /guides and /media). Keep in step with it:
 * next-action requests and form POSTs are matched by the later entries on any path, and off staging these must not start running middleware.
 */
const MATCHER_EXCLUDED_PATH = /^\/(?:_next\/static|_next\/image|favicon\.ico|sw\.js|swe-worker-|manifest\.webmanifest|offline|(?!guides\/|media\/).*\.(?:svg|png|jpg|jpeg|gif|webp)$)/

const FIFTEEN_DAYS_MS = 15 * 24 * 60 * 60 * 1000

/** The app's own links to stored photos and videos (app/media). */
const MEDIA_PREFIX = '/media/'

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl

  // The matcher's second entry (server-action POSTs) also admits paths the first entry excludes (an image-suffixed dynamic
  // URL such as /client-portal/dmc/x.png). Off staging those stay exactly as before: no middleware work at all.
  if (!isStaging() && MATCHER_EXCLUDED_PATH.test(pathname)) return NextResponse.next({ request })

  // === Staging gate (APP_ENV=staging only; a no-op everywhere else) ===
  // First of all, before the database-backed rate limits below (a rejected request must not write a rate-limit row, least of
  // all while maintenance is on), and before the sessionless block on purpose: on a copy of live data, token-gated public routes (client portal, share links,
  // /api/public, cron) must not be served to anonymous visitors either. updateSession runs at most ONCE per request: a gated
  // request's result is reused below (and returned for paths that are sessionless on live, keeping refreshed cookies).
  let stagingSession: UpdateSessionResult | null = null
  if (isStaging()) {
    const gated = await stagingGate(request)
    if (gated.response) return gated.response
    stagingSession = gated.session
  }

  // === Layer 2: per-IP rate limit gates ===
  // /auth/callback: defend the OAuth code-exchange handler against floods.
  // /notifications/unsubscribe: defend HMAC-gated public route from enumeration.
  // Skipped in tests (NODE_ENV === 'test') to avoid Playwright/CI false trips.
  if (process.env.NODE_ENV !== 'test') {
    const ip = getClientIp(request)
    if (ip) {
      if (pathname === '/auth/callback') {
        const limit = await gate('auth_callback', `ip:${ip}`)
        if (!limit.allowed) return tooManyRequests(request, limit, 'auth_callback')
      } else if (pathname.startsWith('/notifications/unsubscribe')) {
        const limit = await gate('unsubscribe', `ip:${ip}`)
        if (!limit.allowed) return tooManyRequests(request, limit, 'unsubscribe')
      } else if (pathname.startsWith('/client-portal')) {
        const limit = await gate('client_portal', `ip:${ip}`)
        if (!limit.allowed) return tooManyRequests(request, limit, 'client_portal')
      } else if (pathname.startsWith('/uir/share')) {
        const limit = await gate('uir_share', `ip:${ip}`)
        if (!limit.allowed) return tooManyRequests(request, limit, 'uir_share')
      } else if (pathname.startsWith('/ci/share')) {
        const limit = await gate('ci_share', `ip:${ip}`)
        if (!limit.allowed) return tooManyRequests(request, limit, 'ci_share')
      } else if (pathname.startsWith('/inspection/share')) {
        const limit = await gate('insp_share', `ip:${ip}`)
        if (!limit.allowed) return tooManyRequests(request, limit, 'insp_share')
      }
    }
  }

  // === Sessionless paths: skip auth work entirely ===
  // These run BEFORE updateSession so public traffic (cron, share links,
  // client portal, Sentry tunnel) never touches the auth path at all — during
  // the Aug 5 auth-service outage even cron routes 504'd because every
  // request blocked on session verification first.
  if (
    // OAuth callback + auth routes: /auth/callback exchanges the code and
    // sets cookies in its own route handler.
    pathname.startsWith('/auth') ||
    // Sentry tunnel route — proxies error reports to *.sentry.io to dodge
    // ad blockers. Must be reachable without a session (errors during signin
    // need to phone home). Under staging it is gated like any page (stagingGate):
    // only an allowlisted session's reports get here.
    pathname.startsWith('/monitoring') ||
    // Email unsubscribe link — arrives in user inboxes and must work without
    // an active session. The page itself verifies the HMAC token before doing
    // anything destructive.
    pathname.startsWith('/notifications/unsubscribe') ||
    // Cron routes — invoked by Vercel Cron with no Supabase session. The
    // route handler authenticates via CRON_SECRET bearer header instead.
    pathname.startsWith('/api/cron/') ||
    // Inbound signed webhooks (Resend delivery events) — no session; the
    // route handler verifies the Svix HMAC signature itself. Scoped to the
    // one route on purpose — a future webhook must add its own exemption
    // consciously.
    pathname.startsWith('/api/webhooks/resend') ||
    // Client DMC signing portal — token-gated, intentionally sessionless.
    pathname.startsWith('/client-portal') ||
    // UIR / Critical Incident / Inspection tokenized public share links —
    // read-only, no session required.
    pathname.startsWith('/uir/share') ||
    pathname.startsWith('/ci/share') ||
    pathname.startsWith('/inspection/share') ||
    // Public data API routes — no session required (CORS + service-role reads).
    pathname.startsWith('/api/public/') ||
    // Public applicant status checker page — no session required. It only calls
    // the public /api/public/applicant-status route and never reads a session.
    pathname.startsWith('/applicant-status') ||
    // Applicants line: the sign-up page and the room screen (app/apply). Neither signs in; both only call
    // /api/public/apply. Exact or with a slash, so a neighbouring path is not opened with them.
    pathname === '/apply' ||
    pathname.startsWith('/apply/')
  ) {
    return stagingSession ? stagingSession.supabaseResponse : NextResponse.next({ request })
  }

  const { supabaseResponse, user, impersonated, supabase, authOutage, sessionLost, signedOut, lostSessionId } = stagingSession ?? await updateSession(request)

  // Auth service unreachable/degraded (refresh timed out or 5xx): fail fast
  // with an honest 503 instead of hanging to Vercel's 25s kill or bouncing a
  // still-signed-in user to /login. The page auto-retries.
  if (authOutage) {
    return pathname === GUIDE_OFFLINE_ROUTE ? guideUnavailable(request) : authUnavailable(request)
  }

  // Not signed in → send to login
  if (!user) {
    if (pathname.startsWith(MEDIA_PREFIX)) return mediaSignedOutResponse(request, supabaseResponse)
    if (pathname === '/login' || pathname === '/pending') {
      return supabaseResponse
    }
    // The offline guide route's denial contract, never a redirect to /login. NEITHER 401 changes a cookie or deletes the phone's
    // saved copy: a background read must never expire a cookie that may by then belong to the next account on a shared phone.
    // The phone side (lib/offline/guide-store.ts) answers a `session-lost` 401 by closing ONLY the guide for the REJECTED
    // session: the cookie still names the owner, so the owner check alone would stay open. The phone records a DURABLE
    // per-session denial (safe-storage, keyed by that session id, surviving a reload and an offline reopen) and the guide's
    // admission refuses while the cookie's session id is that one. It sets no sign-out latch, so the other offline gates
    // (report forms, the queue) stay open: a background guide check must not unmount a report being typed. A new session id
    // (even for the same user) is unaffected.
    //   sessionLost  the auth service CONFIRMED the session gone AND the rejected token names its session: 401
    //                {"error":"session-lost","sessionId":"<session_id claim of the request's own rejected token>"}. The phone binds
    //                its denial to it; the server trusts nothing back. A confirmed loss whose token names no session
    //                is the plain 503 below: an id-less 401 could deny a newer sign-in. Such a token gives the phone NO denial
    //                signal, so the guide's offline admission (PR 1b) must itself REFUSE whenever the cookie's session id is
    //                unreadable (this app's own impersonation tokens carry no session_id, lib/impersonation/jwt.ts), as
    //                lib/offline/session-cookie.ts already requires of every session-bound caller: fail closed on its own.
    //   signedOut    the request carried none of this project's auth cookies (can be another tab mid cookie-rewrite): 401
    //                {"error":"signed-out"}.
    //   anything else (a null answer with cookies present, a 429, no status) is the plain 503: keep.
    if (pathname === GUIDE_OFFLINE_ROUTE) {
      if (sessionLost && lostSessionId) return guideDeniedResponse({ error: 'session-lost', sessionId: lostSessionId })
      if (signedOut) return guideDeniedResponse({ error: 'signed-out' })
      return guideUnavailable(request)
    }
    // A server-action POST (the offline-capable report forms' online submit) must not be redirected: Next would
    // navigate the tab to /login and unmount the form, losing the typed report. Answer it with a plain-text 401 the
    // client reads as 'signed out' (lib/auth/signed-out.ts) and stays put (#2034).
    // SCOPE: this is app-wide on purpose, not just the offline forms. isServerActionPost matches ANY server-action POST
    // outside /login and /pending, so every session-less action call on any page rejects on the client with
    // Error(SIGNED_OUT_BODY) and no navigation. Owner decision: every page stays put and shows the signed-out note
    // (SIGNED_OUT_NOTE), nothing typed is lost. The shared readers: actionFailureText (lib/ui/failure-text.ts), thrownFailure
    // (lib/supabase/action-failure.ts), startBackoffPoll (pauses), the error boundaries and the sign-out controls
    // (lib/auth/already-signed-out.ts). The Sentry ignore lists are in lib/monitoring/ignore-errors.ts.
    if (isServerActionPost(request)) return signedOutActionResponse(supabaseResponse)
    // A page navigation keeps the page the link pointed to as ?next= (#3368), like the staging branch; /dashboard needs none.
    const target = new URL('/login', request.url)
    const from = sanitizeNextPath(pathname + request.nextUrl.search)
    if (from && from !== '/dashboard') target.searchParams.set('next', from)
    return authRedirect(request, target, supabaseResponse)
  }

  // /login with a locally valid JWT: the JWT proves nothing about a session revoked server-side (signed out on another
  // device, global scope), and a server action must not delete that session's cookie (lib/supabase/server.ts), so without
  // this the user is bounced from /login back into the app and cannot sign in again until the token expires (#2034). Ask
  // the auth service ONCE (/login is low-volume): a dead session has its auth cookies cleared here, where cookies can be
  // written, and the login page renders. A service that does not answer ('unknown') changes nothing.
  if (pathname === '/login' && (await checkSessionLive(supabase)) === 'dead') {
    return loginWithSessionCleared(request, supabaseResponse)
  }

  // The moved phone's "Is this you?" check (#397) comes before anything about this account: a forced form shown first
  // would be filled in under whoever happens to be signed in here. So the check, and a /login on its way there, pass the
  // gates below. Returning before the profile read also means no profile cookie is minted, so wherever the check sends
  // them next is gated as usual.
  const loginNext = pathname === '/login' ? sanitizeNextPath(request.nextUrl.searchParams.get('next')) : null
  if (loginNext && isMovedCheck(loginNext)) return authRedirect(request, loginNext, supabaseResponse)
  if (pathname === MOVED_PATH) return supabaseResponse

  // The two "forced form" pages are themselves bypassed by the gate so users
  // can actually reach them. They have their own server-side checks to redirect
  // away if the form is no longer required. Bypassing BEFORE the profile read
  // (it used to sit after) means they cost nothing here at all.
  if (pathname === '/profile-setup' || pathname === '/accessibility/new') {
    return supabaseResponse
  }

  // The offline guide route is a read-only API with its own authorization: skip the page-only profile read below (a signed-in
  // request must not cost a profiles query, and its answer never depends on the profile cookie). /media/ is the same: its route
  // reads the account itself, and a page of thumbnails must not pay for a second read each.
  if (pathname === GUIDE_OFFLINE_ROUTE || pathname.startsWith(MEDIA_PREFIX)) return supabaseResponse

  const now = Date.now()

  // Fast path for /dashboard traffic — every page, every soft navigation and
  // every <Link> prefetch used to re-read `profiles` to answer three stable
  // yes/no questions. A signed 60s cookie stands in, exactly as the training
  // gate below does for its RPC.
  //
  // Scoped to /dashboard on purpose: /login and /pending branch on the
  // off-nominal states (pending, needs-setup) that are NEVER cached, so they
  // always read live and are low-volume anyway.
  const cachedVerdict = pathname.startsWith('/dashboard')
    ? await verifyProfileCookie(request.cookies.get(PROFILE_COOKIE_NAME)?.value, user.id, now)
    : null

  // A server-action POST must not be redirected by the account gates below: it gets a text answer (lib/auth/account-gate.ts).
  // Except while an admin views as someone else: "Stop & return to Super Admin" is itself an action, and the pages the
  // redirects land on carry it, so a refusal would trap the admin in the other account. That is read from the verified
  // token's claim, never from the backup cookie: any session can send that cookie and would skip the live read and the answer.
  const answersAction = isServerActionPost(request) && !impersonated

  // Such an action never stands on the cached verdict: inside its 60s a login just turned off would skip the gates here,
  // the action's own role gate would refuse with no retry, and a queued offline report would be failed for good (#727).
  // It costs one profiles read per action. Page loads, soft navigations and prefetches keep the cookie.
  const profileVerdict = answersAction ? null : cachedVerdict

  // Admins don't have an employees row, so the accessibility form (which
  // requires an employee link) would bounce them back to /pending and create
  // a redirect loop. Skip the accessibility gate for admins entirely.
  let profile: Pick<Profile, 'status' | 'roles' | 'profile_form_submitted_at' | 'last_accessibility_at'> | null = null
  let profileUnread = false
  let isAdmin = profileVerdict?.isAdmin ?? false
  if (!profileVerdict) {
    const { data, error, status } = await supabase
      .from('profiles')
      .select('status, roles, profile_form_submitted_at, last_accessibility_at')
      .eq('id', user.id)
      .single<Pick<Profile, 'status' | 'roles' | 'profile_form_submitted_at' | 'last_accessibility_at'>>()
    profile = data
    // PGRST116 is "no profile row"; any other error, or no answer at all, says nothing about the account.
    profileUnread = status === 0 || (!!error && error.code !== 'PGRST116')
    isAdmin = isAdminRole(profile?.roles)
  }
  let mintedProfileCookie: string | null = null

  // Signed in user hitting /login → bounce per status.
  if (pathname === '/login') {
    if (profile?.status === 'active') {
      // ?next= (the page the sign-in was for, #3368). A person who still owes the accessibility report goes to the form first and
      // the form sends them on to next; only when nothing is owed does next (else /dashboard) apply.
      const next = sanitizeNextPath(request.nextUrl.searchParams.get('next'))
      if (!isAdmin && needsAccessibilityReport(profile)) {
        const target = new URL('/accessibility/new', request.url)
        if (next && next !== '/dashboard') target.searchParams.set('next', next)
        return authRedirect(request, target, supabaseResponse)
      }
      return authRedirect(request, next ?? '/dashboard', supabaseResponse)
    }
    return authRedirect(
      request,
      needsProfileSetup(profile) ? '/profile-setup' : '/pending',
      supabaseResponse,
    )
  }

  // /pending: active users move on; users who haven't filled the setup form
  // get sent to the form first.
  if (pathname === '/pending') {
    if (profile?.status === 'active') {
      return authRedirect(
        request,
        !isAdmin && needsAccessibilityReport(profile) ? '/accessibility/new' : '/dashboard',
        supabaseResponse,
      )
    }
    if (needsProfileSetup(profile)) {
      return authRedirect(request, '/profile-setup', supabaseResponse)
    }
    return supabaseResponse
  }

  // Dashboard routes: must be active AND have a fresh accessibility report.
  if (pathname.startsWith('/dashboard')) {
    // Skipped entirely on a cookie hit — the cookie is only ever minted for a
    // user who passed both of these, and a user who fails either is never
    // cached, so becoming active / filing the form / filing the report all take
    // effect on the very next request.
    if (!profileVerdict) {
      if (!profile || profile.status !== 'active') {
        if (answersAction) {
          return profileUnread
            ? accountGateResponse(supabaseResponse, 503, ACCOUNT_UNREAD_BODY)
            : accountGateResponse(supabaseResponse, 403, LOGIN_NOT_ACTIVE_BODY)
        }
        if (needsProfileSetup(profile)) {
          return authRedirect(request, '/profile-setup', supabaseResponse)
        }
        return authRedirect(request, '/pending', supabaseResponse)
      }

      if (!isAdmin && needsAccessibilityReport(profile)) {
        if (answersAction) return accountGateResponse(supabaseResponse, 403, ACCESSIBILITY_DUE_BODY)
        // The gate fires on ANY /dashboard URL, so a bare redirect throws the
        // guard's actual destination away — every deep link (a nudge email's
        // My Documents link, a shared DAR date) landed them on the dashboard
        // root after filing instead. Round-trip it as ?next= and let the submit
        // action put them back.
        const target = new URL('/accessibility/new', request.url)
        const from = sanitizeNextPath(pathname + request.nextUrl.search)
        if (from && from !== '/dashboard') target.searchParams.set('next', from)
        return authRedirect(request, target, supabaseResponse)
      }

      // Everything above passed, so this user is fully clear and safe to cache.
      // Nothing below this point re-reads the profile.
      // Not while the cookie sent is still valid (an action's live read): a cookie set here makes Next re-render the
      // page on the action's answer.
      mintedProfileCookie = cachedVerdict ? null : await signProfileCookie(user.id, { isAdmin }, now)
    }

    // Training completion gate (Plan 6). Runs ONLY for non-admin guards on
    // non-duty, non-training /dashboard pages — exactly where a redirect or
    // banner is meaningful. Admins skip (high-frequency power users); duty
    // surfaces (soundoff/DTR/settings/notifications/training) are never gated.
    if (!isAdmin && !isDutySafePath(pathname)) {
      // The verdict is stable minute-to-minute, so a 60s signed cookie stands
      // in for the RPC on repeat requests (incl. every <Link> prefetch) —
      // this RPC was the app's #1 by call count. Locked verdicts are never
      // cached, so a hard lock always re-checks and lifts immediately.
      let verdict = await verifyGateCookie(
        request.cookies.get(GATE_COOKIE_NAME)?.value, user.id, now,
      )
      let mintedCookie: string | null = null
      if (!verdict) {
        const { data: gateData } = await (supabase as any).rpc('training_gate_inputs')
        const gateRow = (Array.isArray(gateData) ? gateData[0] : gateData) as (GateInputsRow & { retro?: unknown }) | undefined
        const inputs = toGateInputs(gateRow, now)
        const decision = evaluateGate(inputs)
        const retro = evaluateRetroGate(
          toRetroInputs((gateRow?.retro ?? null) as any, inputs.employeeType, inputs.employeeStatus, now),
        )

        // Hard lock (either dimension): redirect, and never cache it. Carries
        // ?next= for the same reason the accessibility gate does — this fires
        // on any non-duty-safe /dashboard URL, so a bare redirect loses where
        // the user was going. Unlike the accessibility form there's no single
        // submit to bounce off, so the training portal keeps the destination
        // and offers it back as a link once the lock lifts (see
        // TrainingReturnLink) rather than force-redirecting later.
        if (decision.locked || retro.locked) {
          if (answersAction) return accountGateResponse(supabaseResponse, 403, TRAINING_LOCK_BODY)
          const target = new URL('/dashboard/training', request.url)
          const cameFrom = sanitizeNextPath(pathname + request.nextUrl.search)
          if (cameFrom && cameFrom !== '/dashboard') target.searchParams.set('next', cameFrom)
          return authRedirect(request, target, supabaseResponse)
        }

        verdict = {
          applies: decision.applies || retro.applies,
          gateHeader: decision.showBanner ? encodeGate(inputs.mode, decision) : null,
          retroHeader: retro.showBanner ? encodeRetro(retro) : null,
        } satisfies GateVerdict
        mintedCookie = await signGateCookie(user.id, verdict, now)
      }

      // Soft-land an applying guard on the dashboard root. No ?next= here:
      // this only fires on /dashboard itself, so there is no destination to
      // preserve — the dashboard root is where they'd have landed anyway.
      // An action POST is not landed anywhere: it goes through like any other request.
      if (verdict.applies && pathname === '/dashboard' && !answersAction) {
        const redirectRes = authRedirect(request, '/dashboard/training', supabaseResponse)
        setGateCookie(redirectRes, mintedCookie)
        setProfileCookie(redirectRes, mintedProfileCookie)
        return redirectRes
      }

      // Soft banner(s): forward modified request headers for the layout.
      if (verdict.gateHeader || verdict.retroHeader) {
        const requestHeaders = new Headers(request.headers)
        if (verdict.gateHeader) requestHeaders.set('x-training-gate', verdict.gateHeader)
        if (verdict.retroHeader) requestHeaders.set('x-training-retro', verdict.retroHeader)
        const bannerRes = NextResponse.next({ request: { headers: requestHeaders } })
        carryAuthCookies(supabaseResponse, bannerRes)
        setGateCookie(bannerRes, mintedCookie)
        setProfileCookie(bannerRes, mintedProfileCookie)
        return bannerRes
      }

      setGateCookie(supabaseResponse, mintedCookie)
    }

    // Admin-only section. `isAdmin` here may come from the 60s cookie, which is
    // fine: this is a redirect convenience, not the authorization boundary —
    // every admin page and gated action re-reads `profiles` live through
    // getAdminAccess(). A just-demoted admin reaching the page inside the TTL
    // is denied by the page itself.
    if (pathname.startsWith('/dashboard/admin') && !isAdmin) {
      return authRedirect(request, '/dashboard', supabaseResponse)
    }

    setProfileCookie(supabaseResponse, mintedProfileCookie)
  }

  return supabaseResponse
}

// === Staging gate helpers ===

const STAGING_DENIED_BODY = 'Staging access denied'

/**
 * A POST Next may run as a server action even without the `next-action` header: a no-JS form submit (multipart/form-data, or
 * urlencoded). Staging-only check; the shared isServerActionPost (used off staging) is deliberately unchanged.
 */
function isFormPost(request: NextRequest): boolean {
  if (request.method !== 'POST') return false
  const type = (request.headers.get('content-type') ?? '').toLowerCase()
  return type.startsWith('multipart/form-data') || type.startsWith('application/x-www-form-urlencoded')
}

/**
 * A server-action POST (with or without the header), any other non-GET/HEAD request (a 307 keeps the method, so a redirect to
 * /login or /staging-denied would loop), or a non-GET call to /api/*: answered with a terminal status, never a rewrite or redirect.
 */
function isTerminalStagingRequest(request: NextRequest): boolean {
  const readOnly = request.method === 'GET' || request.method === 'HEAD'
  return isServerActionPost(request) || isFormPost(request) || !readOnly || (request.method !== 'GET' && request.nextUrl.pathname.startsWith('/api/'))
}

/** Terminal 403 with the same `text/plain` shape as signedOutActionResponse (the client reducer throws the body before any navigation). */
function stagingForbiddenResponse(from?: NextResponse, headers: Record<string, string> = {}): NextResponse {
  const res = new NextResponse(STAGING_DENIED_BODY, { status: 403, headers: { 'content-type': 'text/plain', ...headers } })
  if (from) carryAuthCookies(from, res)
  return res
}

/** Turn a request away: the notice page (`?r=` = a constant reason), or a terminal 403 for actions and non-GET API calls. */
function stagingDeny(request: NextRequest, reason: string | null, from?: NextResponse, redirect = false): NextResponse {
  if (isTerminalStagingRequest(request)) return stagingForbiddenResponse(from)
  const target = new URL(STAGING_DENIED_PATH, request.url)
  if (reason) target.searchParams.set('r', reason)
  // A signed-in unlisted person gets a real redirect (their session was just revoked): a rewrite would leave the blocked url
  // in the address bar.
  const res = redirect ? NextResponse.redirect(target) : NextResponse.rewrite(target)
  if (from) carryAuthCookies(from, res)
  return res
}

const STAGING_REVOKE_TIMEOUT_MS = 5000

/**
 * A signed-in person the allowlist turns away loses the session as far as this app can take it: the refresh token is revoked
 * at the auth service (local sign-out: this session only), the auth cookies are expired on the answer, and every app request
 * is denied. It does NOT cut the person off from the database at once: an access JWT already issued stays valid at PostgREST
 * until it expires, and the browser talks to Supabase directly. That closure belongs to the refresh tooling (PR B):
 * `--allowlist-only` bans every removed user by id and purges their sessions, and the staging project's JWT expiry is set to a
 * short value at provisioning and read back by verifyIdentity. A failure or timeout here never lets the request through: the
 * caller denies either way.
 * The offline guide route's 403 expires no cookie (its own contract: a background read must not touch another account's cookie).
 */
async function revokeDeniedSession(session: UpdateSessionResult): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      session.supabase.auth.signOut({ scope: 'local' }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), STAGING_REVOKE_TIMEOUT_MS) }),
    ])
  } catch {
    // deny regardless
  } finally {
    clearTimeout(timer)
  }
}

/** Expire every Supabase auth cookie of the request (and any the refresh just set) on `to`, after `from`'s cookies were carried. */
function expireAuthCookies(request: NextRequest, from: NextResponse, to: NextResponse): void {
  const names = new Set([...request.cookies.getAll(), ...from.cookies.getAll()].map((c) => c.name).filter((n) => AUTH_COOKIE_NAME.test(n)))
  for (const name of names) to.cookies.set(name, '', { path: '/', maxAge: 0 })
}

/**
 * Order: the denied page itself passes (no loop) -> config problem -> maintenance -> exempt paths -> session decision.
 * The two exemptions (denied page, exempt paths) apply to non-action requests only.
 * `response` set: answer with it. Otherwise continue; `session` is the one updateSession result when a decision needed it
 * (exempt paths take none and continue exactly as on live).
 */
async function stagingGate(request: NextRequest): Promise<{ response: NextResponse; session: null } | { response: null; session: UpdateSessionResult | null }> {
  const { pathname } = request.nextUrl
  // A server action's id is not bound to the page it is POSTed to, and Next runs a no-JS form POST as an action too: the three
  // pages (the denied page, /login, /auth/callback) are exempt for GET/HEAD only, any other method takes the same decision as
  // on any gated path below. The Sentry tunnel (/monitoring) has no exemption under staging: error reports reach Sentry only from
  // allowlisted sessions (the browser sends its same-origin cookies with Sentry's fetch/beacon), and anonymous pre-sign-in errors
  // on staging are not reported (an accepted trade-off). Off staging /monitoring stays sessionless via the block in `middleware`.
  const readOnly = request.method === 'GET' || request.method === 'HEAD'
  if (pathname === STAGING_DENIED_PATH && readOnly) return { response: NextResponse.next({ request }), session: null }

  const problem = stagingConfigProblem()
  if (problem) return { response: stagingDeny(request, problem), session: null }
  if (await stagingMaintenanceOn()) return { response: stagingDeny(request, STAGING_REASON_MAINTENANCE), session: null }
  if (isStagingExemptPath(pathname) && readOnly) return { response: null, session: null }

  const session = await updateSession(request)
  // Never allow through on an unreachable auth service.
  if (session.authOutage) {
    return { response: pathname === GUIDE_OFFLINE_ROUTE ? guideUnavailable(request) : authUnavailable(request), session: null }
  }
  const access = stagingAccessDecision(session.user)
  if (access === 'allowed') return { response: null, session }
  // A confirmed allowlist denial answers the offline guide route with the terminal 403: the phone deletes its saved copy on a 403
  // and keeps it on a 200 notice page. Maintenance and config-problem answers (above) stay non-terminal on purpose.
  if (access === 'denied') {
    await revokeDeniedSession(session)
    // No cookies from session.supabaseResponse (a revoked session's refresh must not reach the browser) and never cached, like guideDeniedResponse.
    if (pathname === GUIDE_OFFLINE_ROUTE) return { response: stagingForbiddenResponse(undefined, GUIDE_PRIVATE_HEADERS), session: null }
    const res = stagingDeny(request, null, session.supabaseResponse, true)
    expireAuthCookies(request, session.supabaseResponse, res)
    return { response: res, session: null }
  }
  // anonymous. The offline guide route keeps its own 401/503 denial contract below.
  if (pathname === GUIDE_OFFLINE_ROUTE) return { response: null, session }
  if (pathname.startsWith(MEDIA_PREFIX)) return { response: mediaSignedOutResponse(request, session.supabaseResponse), session: null }
  if (isTerminalStagingRequest(request)) return { response: signedOutActionResponse(session.supabaseResponse), session: null }
  const target = new URL('/login', request.url)
  const next = sanitizeNextPath(pathname + request.nextUrl.search)
  if (next) target.searchParams.set('next', next)
  return { response: authRedirect(request, target, session.supabaseResponse), session: null }
}

// 503 for an auth-service outage. HTML requests get a small self-retrying
// page; everything else (server-action POSTs, fetch calls) gets JSON. The
// Retry-After header matches the meta refresh so well-behaved clients and
// humans retry on the same cadence.
function authUnavailable(request: NextRequest): NextResponse {
  const retryAfterSeconds = 15
  const wantsHtml = (request.headers.get('accept') ?? '').includes('text/html')
  if (!wantsHtml) {
    return NextResponse.json(
      { error: 'Sign-in service is temporarily unavailable. Please retry.' },
      { status: 503, headers: { 'Retry-After': String(retryAfterSeconds) } },
    )
  }
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="${retryAfterSeconds}">
<title>Eagle Watch — one moment</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0;
         display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
  main { text-align: center; padding: 2rem; max-width: 26rem; }
  h1 { font-size: 1.25rem; margin-bottom: .5rem; }
  p { color: #94a3b8; font-size: .9rem; line-height: 1.5; }
</style>
</head>
<body>
<main>
  <h1>One moment&hellip;</h1>
  <p>Eagle Watch is having trouble reaching the sign-in service. This page will
  retry automatically in ${retryAfterSeconds} seconds &mdash; your session is safe.</p>
</main>
</body>
</html>`
  return new NextResponse(html, {
    status: 503,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Retry-After': String(retryAfterSeconds),
      'Cache-Control': 'no-store',
    },
  }) as NextResponse
}

// Re-apply the auth cookies updateSession set on `supabaseResponse` onto a new
// response we return early (redirect or header-forward). Without this a Supabase
// token refresh that happened during updateSession() is silently dropped.
// Attach a freshly minted gate-verdict cookie (no-op when the verdict came
// from an existing cookie, or when no signing secret is configured).
function setGateCookie(res: NextResponse, value: string | null): void {
  if (!value) return
  res.cookies.set(GATE_COOKIE_NAME, value, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/dashboard',
    maxAge: GATE_COOKIE_TTL_SECONDS,
  })
}

/** Same contract as setGateCookie, for the profile verdict. Scoped to
 *  /dashboard because that is the only path that reads it. */
function setProfileCookie(res: NextResponse, value: string | null): void {
  if (!value) return
  res.cookies.set(PROFILE_COOKIE_NAME, value, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/dashboard',
    maxAge: PROFILE_COOKIE_TTL_SECONDS,
  })
}

/** A Next server-action invocation: a POST with the `next-action` header. */
function isServerActionPost(request: NextRequest): boolean {
  return request.method === 'POST' && request.headers.has('next-action')
}

/**
 * The answer to a signed-out server-action POST. The content type must be EXACTLY 'text/plain': the client reducer
 * (server-action-reducer.js) throws Error(body) before any navigation only for a non-RSC, non-redirect response with
 * status >= 400 and that exact type. Carries refreshed auth cookies like authRedirect does.
 */
function signedOutActionResponse(from: NextResponse): NextResponse {
  const res = new NextResponse(SIGNED_OUT_BODY, { status: 401, headers: { 'content-type': 'text/plain' } })
  carryAuthCookies(from, res)
  return res
}

/**
 * The answer to a server-action POST an account gate turns away. Same shape and cookie rule as signedOutActionResponse:
 * the client reducer throws the body before any navigation.
 */
function accountGateResponse(from: NextResponse, status: 403 | 503, body: AccountGateBody): NextResponse {
  const res = new NextResponse(body, { status, headers: { 'content-type': 'text/plain' } })
  carryAuthCookies(from, res)
  return res
}

/**
 * A signed-out request under /media/. A browser opening the link goes to sign-in and comes back through /dashboard/photo. Anything
 * else (an <img>, a <video>, a fetch, any other method) gets a 401 built fresh, with NO Set-Cookie: a page of thumbnails makes many
 * background requests, and a late one must not expire the cookie of whoever has signed in since on a shared phone.
 */
function mediaSignedOutResponse(request: NextRequest, from: NextResponse): NextResponse {
  const readOnly = request.method === 'GET' || request.method === 'HEAD'
  const navigation = request.headers.get('sec-fetch-dest') === 'document' || request.headers.get('sec-fetch-mode') === 'navigate'
  if (readOnly && navigation) {
    const target = new URL('/login', request.url)
    target.searchParams.set('next', `/dashboard/photo?src=${encodeURIComponent(request.nextUrl.pathname)}`)
    return authRedirect(request, target, from)
  }
  return new NextResponse('Please sign in', {
    status: 401,
    headers: { 'content-type': 'text/plain', 'Cache-Control': 'private, no-store', Vary: 'Cookie' },
  })
}

/** The 503 for the offline guide route: per-user route, so never cacheable by a shared cache. */
function guideUnavailable(request: NextRequest): NextResponse {
  const res = authUnavailable(request)
  res.headers.set('Cache-Control', 'private, no-store')
  res.headers.set('Vary', 'Cookie')
  return res
}

/**
 * 401 for the offline guide route: `session-lost` (the auth service confirmed the session gone; carries the rejected token's
 * session id) or `signed-out` (the request carried no auth cookie of this project). Deliberately carries NO Set-Cookie: the SDK's queued cookie deletions are not forwarded.
 */
const GUIDE_PRIVATE_HEADERS = { 'Cache-Control': 'private, no-store', Vary: 'Cookie' }

function guideDeniedResponse(body: { error: 'session-lost'; sessionId: string } | { error: 'signed-out' }): NextResponse {
  return NextResponse.json(
    body,
    { status: 401, headers: GUIDE_PRIVATE_HEADERS },
  )
}

/**
 * Let the request through to the login page with the Supabase auth cookies gone: dropped from the request the page is
 * rendered from (so LoginPage's own signed-in redirect sees nobody) and expired in the browser. Any other cookie set on
 * `from` (a refresh) is carried over untouched, except an auth cookie, which the clearing replaces.
 */
function loginWithSessionCleared(request: NextRequest, from: NextResponse): NextResponse {
  const names = request.cookies.getAll().map((c) => c.name).filter((n) => AUTH_COOKIE_NAME.test(n))
  for (const name of names) request.cookies.delete(name)
  const res = NextResponse.next({ request })
  for (const cookie of from.cookies.getAll()) {
    if (!AUTH_COOKIE_NAME.test(cookie.name)) res.cookies.set(cookie)
  }
  for (const name of names) res.cookies.set(name, '', { path: '/', maxAge: 0 })
  return res
}

function carryAuthCookies(from: NextResponse, to: NextResponse): void {
  for (const cookie of from.cookies.getAll()) {
    to.cookies.set(cookie)
  }
}

/**
 * Redirect that preserves whatever auth cookies `updateSession()` just set.
 *
 * EVERY post-session redirect in this file must go through this. A bare
 * `NextResponse.redirect()` builds a fresh response, so a token Supabase
 * refreshed during this request is silently dropped — the browser keeps the
 * old (possibly already-rotated) token and can get bounced to /login on the
 * next click. The training-gate redirects always did this by hand; the rest
 * did not.
 */
function authRedirect(request: NextRequest, to: string | URL, from: NextResponse): NextResponse {
  const res = NextResponse.redirect(to instanceof URL ? to : new URL(to, request.url))
  carryAuthCookies(from, res)
  return res
}

function needsProfileSetup(
  profile: Pick<Profile, 'status' | 'profile_form_submitted_at'> | null | undefined,
): boolean {
  if (!profile) return true
  if (profile.status === 'active') return false
  // A deactivated account never sees the setup form (the page redirects it to /pending, which shows why).
  if (profile.status === 'inactive') return false
  return !profile.profile_form_submitted_at
}

function needsAccessibilityReport(
  profile: Pick<Profile, 'last_accessibility_at'> | null | undefined,
): boolean {
  if (!profile) return false
  if (!profile.last_accessibility_at) return true
  const last = Date.parse(profile.last_accessibility_at)
  if (Number.isNaN(last)) return true
  return Date.now() - last > FIFTEEN_DAYS_MS
}

export const config = {
  matcher: [
    // Exclude Next static assets, images, and the PWA files (service worker,
    // its esbuild worker chunks, source map, and the web manifest). Without the
    // PWA exclusions, an unauthenticated request to /sw.js or /manifest.webmanifest
    // is redirected to /login (text/html) — which breaks service-worker
    // registration on logged-out pages and makes the manifest unreadable pre-login.
    // /offline must also be public: the SW precaches it via a network fetch at
    // install time; if that install happens while logged out, a gated /offline
    // would cache the /login redirect AS the offline fallback (serving the login
    // page when truly offline instead of the offline screen).
    // /guides/* is carved OUT of the image exemption: in-app guide assets
    // (admin-UI screenshots with real employee names) must require a session
    // like the sibling guide PDFs already do — in-app <img> requests carry
    // cookies, so nothing changes for logged-in users. /media/* (stored photos
    // and videos, app/media) is carved out the same way.
    '/((?!_next/static|_next/image|favicon.ico|sw\\.js|swe-worker-|manifest\\.webmanifest|offline|(?!guides/|media/).*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
    // Server actions run on the URL of the page that invoked them, so a dynamic page whose last segment ends in an image
    // suffix (/client-portal/dmc/x.png) would otherwise take action POSTs with no staging gate. Off staging the middleware
    // returns at once for the paths the entry above excludes (MATCHER_EXCLUDED_PATH).
    { source: '/:path*', has: [{ type: 'header', key: 'next-action' }] },
    // A no-JS form submit is run as a server action by Next without that header, so it needs the same reach.
    { source: '/:path*', has: [{ type: 'header', key: 'content-type', value: 'multipart/form-data.*' }] },
    { source: '/:path*', has: [{ type: 'header', key: 'content-type', value: 'application/x-www-form-urlencoded.*' }] },
  ],
}
