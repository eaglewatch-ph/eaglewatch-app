// app/api/public/health/route.ts
//
// Production health probe for the external uptime monitor (Sentry Uptime: GET
// every 60 s from US datacenter IPs). Sessionless — `/api/public/` is exempt in
// middleware.ts — so the probe needs no cookie and never creates one.
//
// WHY NOT /login: the monitor used to poll /login, but an anonymous request to
// /login is answered by the app alone and never touches Supabase. A Supabase
// auth or database outage — guards unable to sign in or file — therefore kept
// the monitor green. This route goes red in exactly those cases, via two
// independent checks run IN PARALLEL (each with its own 4 s budget, so the
// checks cost ~4 s at worst, not 8; behind the 1.5 s limiter deadline below the
// worst case is ~5.5 s, inside the monitor's 10 s timeout):
//   - db:   one head-style read through the service-role client. Catches a
//           down / saturated Postgres or PostgREST, or a broken service key.
//   - auth: GET <supabase>/auth/v1/health with the anon key. Catches a GoTrue
//           outage, which a database read cannot see (sign-in is a separate
//           service).
//
// The body only ever carries the fixed words 'ok' | 'fail' per check — never an
// error message, host, key or stack. Detail goes to the server log (constant
// first argument, values in the object — see `npm run lint:log-args`).
//
// Abuse bound: the route is public and does a DB read, so it is rate limited
// per IP INSIDE the handler (30/min, `health_check`). The limiter fails OPEN —
// checkRateLimit swallows store errors and allows — because a limiter outage
// must never be reported as "the app is down". The limiter RPC has no deadline
// of its own, so the handler gives it LIMITER_TIMEOUT_MS (raced, and an abort
// signal cancels the request) and fails open on a stall. A rate-limited probe
// gets 429.
//
// CORS: every answer may be read by the old address (eaglewatch.vercel.app), whose
// NewAddressBanner moves a guard here only on a 2xx (#397). A plain GET with no
// custom header needs no preflight, so there is no OPTIONS handler.
//
// `force-dynamic` + `Cache-Control: no-store` rule out Next's data cache and any
// CDN/edge cache: a cached 200 would hide exactly the outage this exists to see.
import { NextResponse, type NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { checkRateLimit } from '@/lib/rate-limit/check'
import { RATE_LIMITS } from '@/lib/rate-limit/limits'
import { getClientIp } from '@/lib/rate-limit/ip'
import { VERCEL_HOST } from '@/lib/app-host'

export const dynamic = 'force-dynamic'

const CHECK_TIMEOUT_MS = 4000
const LIMITER_TIMEOUT_MS = 1500
const ALLOW_ORIGIN = `https://${VERCEL_HOST}`
const HEADERS = { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': ALLOW_ORIGIN }

type CheckResult = 'ok' | 'fail'

async function checkDb(): Promise<CheckResult> {
  try {
    const supabase = createAdminClient()
    // supabase-js RETURNS errors (network failures resolve as { error, status: 0 }),
    // so .error is the signal; the catch only covers a throwing client factory.
    const { error } = await supabase
      .from('payroll_batches')
      .select('id', { head: true })
      .limit(1)
      .abortSignal(AbortSignal.timeout(CHECK_TIMEOUT_MS))
    if (error) {
      console.error('[health] check failed', { check: 'db', code: error.code, error })
      return 'fail'
    }
    return 'ok'
  } catch (error) {
    console.error('[health] check failed', { check: 'db', error })
    return 'fail'
  }
}

async function checkAuth(): Promise<CheckResult> {
  try {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL
    const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
    if (!url || !key) throw new Error('supabase_env_missing')
    const res = await fetch(`${url}/auth/v1/health`, {
      headers: { apikey: key },
      cache: 'no-store',
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    })
    void res.body?.cancel().catch(() => {})
    if (res.status !== 200) {
      console.error('[health] check failed', { check: 'auth', status: res.status })
      return 'fail'
    }
    return 'ok'
  } catch (error) {
    console.error('[health] check failed', { check: 'auth', error })
    return 'fail'
  }
}

const LIMITER_TIMED_OUT = Symbol('limiter_timed_out')

// authz-ok: public-by-design — uptime probe (see header). Per-IP rate limit inside the handler; the service-role read (checkDb) is a head-only
//   count query whose result is discarded, and the body carries only the fixed words ok/fail per check — no row, error text, host or key.
export async function GET(req: NextRequest): Promise<NextResponse> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const { limit, windowSeconds } = RATE_LIMITS.health_check
    const rl = await Promise.race([
      checkRateLimit({
        key: `health_check:ip:${getClientIp(req) ?? 'unknown'}`,
        limit,
        windowSeconds,
        signal: AbortSignal.timeout(LIMITER_TIMEOUT_MS),
      }),
      new Promise<typeof LIMITER_TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(LIMITER_TIMED_OUT), LIMITER_TIMEOUT_MS)
      }),
    ])
    if (rl === LIMITER_TIMED_OUT) {
      // Fail open: a stalled limiter must not push the probe past the monitor's timeout.
      console.error('[health] rate limiter timed out, failing open', {
        timeoutMs: LIMITER_TIMEOUT_MS,
      })
    } else if (!rl.allowed) {
      return NextResponse.json(
        { error: 'rate_limit_exceeded', retryAfter: rl.retryAfter },
        { status: 429, headers: { ...HEADERS, 'Retry-After': String(rl.retryAfter) } },
      )
    }
  } catch (error) {
    // Fail open: a limiter outage must not read as a false "down".
    console.error('[health] rate limiter failed open', { error })
  } finally {
    clearTimeout(timer)
  }

  const [db, auth] = await Promise.all([checkDb(), checkAuth()])
  const ok = db === 'ok' && auth === 'ok'
  return NextResponse.json(
    { ok, checks: { db, auth } },
    { status: ok ? 200 : 503, headers: HEADERS },
  )
}
