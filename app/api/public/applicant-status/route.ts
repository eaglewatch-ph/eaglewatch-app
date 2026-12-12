// app/api/public/applicant-status/route.ts
//
// PUBLIC (no auth) endpoint for the job-applicant status checker (spec §8).
// Receives a mobile number + last name, returns ONLY a status label — no PII.
// Security boundaries (all must hold):
//   - Rate-limited per IP before any DB work (20/min).
//   - Cloudflare Turnstile verification (skipped with no key in dev/preview/CI; rejects in production when the key is missing).
//   - Two-field lookup (mobile NSN + last name substring).
//   - Response is PII-free: status label + next-step text + submittedAt only.
//   - Generic { found:false } for both bad input and no-match (no enumeration).
//   - Service-role client bypasses RLS (anon cannot read website_applications).
//   - runtime='nodejs', dynamic='force-dynamic' — no caching (POST + per-request).

import { type NextRequest, NextResponse } from 'next/server'
import { applicantStatusLabel, type ApplicantLang } from '@/lib/website-leads/applicant-status'
import type { ApplicationStatus } from '@/lib/website-leads/transitions'
import { getClientIp } from '@/lib/rate-limit/ip'
import { gate } from '@/lib/rate-limit/wrap'
import { verifyTurnstile } from '@/lib/turnstile'
import { findApplicationByIdentity } from '@/lib/website-leads/applicant-identity'
import { countDocsByType } from '@/lib/website-leads/applicant-documents'
import { createAdminClient } from '@/lib/supabase/admin'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const ALLOW_ORIGIN = 'https://eaglewatch.ph'

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': ALLOW_ORIGIN,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  Vary: 'Origin',
}

// All responses (success and error) carry CORS headers so the marketing
// site's fetch() never hits a CORS error even on 4xx/5xx.
function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: CORS_HEADERS })
}

// authz-ok: public-by-design — CORS preflight, returns headers only.
export async function OPTIONS(): Promise<NextResponse> {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS })
}

const VALID_STATUSES = new Set<string>(['new', 'screening', 'interview', 'hired', 'rejected'])

// authz-ok: public-by-design — pre-session job-applicant status lookup. Per-IP rate limit (gate), Turnstile (verifyTurnstile, lib/turnstile.ts),
//   then the two-field applicant identity check (findApplicationByIdentity, lib/website-leads/applicant-identity.ts: mobile + last name); the response is
//   a PII-free status label for the matched applicant only. Read-only POST, no session state.
export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    // 1. Rate-limit first — before any DB work or body parsing.
    const ip = getClientIp(req)
    const limit = await gate('applicant_status_lookup', `ip:${ip ?? 'unknown'}`)
    if (!limit.allowed) {
      return NextResponse.json(
        { error: 'rate_limited', retryAfter: limit.retryAfter },
        { status: 429, headers: { ...CORS_HEADERS, 'Retry-After': String(limit.retryAfter) } },
      )
    }

    // 2. Parse JSON body.
    let body: {
      mobile?: unknown
      lastName?: unknown
      lang?: unknown
      turnstileToken?: unknown
    }
    try {
      body = await req.json()
    } catch {
      // Malformed JSON — return generic not-found (enumeration-safe).
      return json({ found: false })
    }

    // 3. Turnstile verification (skipped with no key in dev/preview/CI; fails closed in production).
    const t = await verifyTurnstile(
      typeof body.turnstileToken === 'string' ? body.turnstileToken : null,
      ip,
    )
    if (!t.ok) {
      return json({ error: 'verification_failed' }, 403)
    }

    // 4. Validate inputs — return generic { found:false } for bad input so
    //    callers can't distinguish "bad phone" from "not found" (enumeration-safe).
    const mobile = typeof body.mobile === 'string' ? body.mobile : ''
    const last = (typeof body.lastName === 'string' ? body.lastName : '').trim()
    if (mobile.replace(/\D/g, '').slice(-10).length < 10 || last.length < 1) {
      return json({ found: false })
    }
    const l: ApplicantLang = body.lang === 'fil' ? 'fil' : 'en'

    // 5. Lookup via shared identity helper (mirrors the same two-step strategy:
    //    coarse ILIKE filter in DB + normalized mobile refinement in JS).
    const admin = createAdminClient()
    const match = await findApplicationByIdentity(admin, { mobile, lastName: last })

    // 6. No match — generic { found:false }.
    if (!match) {
      return json({ found: false })
    }

    // 7. Guard against unexpected DB values before calling applicantStatusLabel.
    if (!VALID_STATUSES.has(match.status)) {
      return json({ found: false })
    }
    const statusKey = match.status as ApplicationStatus
    const { status, nextStep } = applicantStatusLabel(statusKey, l)

    // Self-service state: the applicant's own offer/document data, NOT PII.
    // NO name, mobile, position, license_no, experience, id added here.
    const meta = (match.meta ?? {}) as Record<string, any>
    const offerAccepted = !!meta.offer_accepted
    const documents = Array.isArray(meta.documents) ? meta.documents : []
    const documentCount = documents.length
    const documentCounts = countDocsByType(documents) // per-slot counts (applicant's own)

    // Return ONLY the status label fields + submittedAt + self-service flags.
    // No name, mobile, position, or other PII (spec §8).
    return json({
      found: true,
      statusKey,
      status,
      nextStep,
      submittedAt: match.created_at,
      offerAccepted,
      documentCount,
      documentCounts,
    })
  } catch (err) {
    console.error('[public/applicant-status] failed', err)
    // Never leak internals or stack traces.
    return json({ error: 'unavailable' }, 503)
  }
}
