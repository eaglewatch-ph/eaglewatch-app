// lib/turnstile.ts
//
// Server-only Cloudflare Turnstile token verifier.
//
// Contract:
//   - If TURNSTILE_SECRET_KEY is absent AND this is a Vercel PRODUCTION
//     deployment (VERCEL_ENV === 'production'), we FAIL CLOSED: return
//     { ok: false, skipped: false } and log a loud server-side error (owner
//     ruling 2026-11-05). A missing secret in production would otherwise turn
//     the bot check off silently.
//   - If the key is absent anywhere else (local dev, Vercel preview, CI /
//     `next start` e2e), every call returns { ok: true, skipped: true } so the
//     endpoint still works without a key.
//   - If the key IS set but the token is missing/empty, we return
//     { ok: false, skipped: false } — a real bot-check failure.
//   - On Cloudflare API network errors we fail OPEN ({ ok: true, skipped: false })
//     and log a warning. Turnstile is a bot deterrent here, NOT the security
//     boundary (rate-limit + two-field lookup + PII-free response are); a
//     Cloudflare outage must not lock out real applicants. This mirrors the
//     fail-open posture of lib/rate-limit/check.ts.
//
// Why VERCEL_ENV and not NODE_ENV: NODE_ENV is 'production' for every
// `next build` / `next start` — including CI's e2e server and Vercel PREVIEW
// deployments, neither of which has the secret. VERCEL_ENV is 'production'
// only on the real production deployment (app/layout.tsx already gates on it).
//
// Owner chore: set TURNSTILE_SECRET_KEY in Vercel env (production + preview)
// and NEXT_PUBLIC_TURNSTILE_SITE_KEY on the frontend. Production rejects every
// public applicant request until the secret key is set.
import 'server-only'

export interface TurnstileResult {
  ok: boolean
  skipped: boolean
}

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'

/**
 * Verify a Cloudflare Turnstile challenge token.
 *
 * @param token   The `cf-turnstile-response` value from the client form.
 * @param ip      Optional requester IP for additional validation.
 */
export async function verifyTurnstile(
  token: string | null | undefined,
  ip?: string | null,
): Promise<TurnstileResult> {
  const secret = process.env.TURNSTILE_SECRET_KEY

  if (!secret) {
    // Production without a secret is a misconfiguration → fail closed, loudly
    // (Sentry's console-logging integration forwards console.error).
    if (process.env.VERCEL_ENV === 'production') {
      console.error(
        '[turnstile] TURNSTILE_SECRET_KEY is not set in production — rejecting the request (failing closed). Set it in Vercel env.',
      )
      return { ok: false, skipped: false }
    }
    // Dev / preview / CI without Turnstile → skip.
    return { ok: true, skipped: true }
  }

  // Key is set but client sent no token → fail (real bot-check failure).
  if (!token) {
    return { ok: false, skipped: false }
  }

  try {
    const params = new URLSearchParams({ secret, response: token })
    if (ip) params.set('remoteip', ip)

    const res = await fetch(SITEVERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    })
    const json = (await res.json()) as { success: boolean }
    return { ok: !!json.success, skipped: false }
  } catch (err) {
    // Cloudflare API unreachable or returned unparseable JSON. Fail open so
    // real applicants aren't blocked during an upstream outage.
    console.warn('[turnstile] verification request failed — failing open', err)
    return { ok: true, skipped: false }
  }
}
