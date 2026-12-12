// app/api/public/applicant-status/accept-offer/route.ts
//
// PUBLIC (no auth) endpoint: hired applicant accepts their offer (PR6d-4 §5.4).
//
// Security boundaries:
//   - Rate-limited per IP (applicant_offer_accept: 5/min) before any DB work.
//   - Cloudflare Turnstile verification (skipped with no key in dev/preview/CI; rejects in production when the key is missing).
//   - Two-field identity check (mobile last-10 + last-name substring) via
//     the shared verifyApplicantWrite helper — identical matching to the lookup route.
//   - Must have status === 'hired'; any other status returns generic not_available.
//   - Write is double-locked: UPDATE … WHERE id = $1 AND status = 'hired'.
//   - Idempotent: if meta.offer_accepted is already set, returns { ok:true, alreadyAccepted:true }.
//   - Never returns PII (name, mobile, position, id are NOT in the response).
//   - runtime='nodejs', dynamic='force-dynamic' — no caching.

import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { verifyApplicantWrite } from '@/lib/website-leads/applicant-identity'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const ALLOW_ORIGIN = 'https://eaglewatch.ph'

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': ALLOW_ORIGIN,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  Vary: 'Origin',
}

function json(body: unknown, status = 200, extra: Record<string, string> = {}): NextResponse {
  return NextResponse.json(body, { status, headers: { ...CORS_HEADERS, ...extra } })
}

// authz-ok: public-by-design — CORS preflight, returns headers only.
export function OPTIONS(): NextResponse {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS })
}

// authz-ok: public-by-design — pre-session applicant write. verifyApplicantWrite (lib/website-leads/applicant-identity.ts) enforces the per-IP
//   rate limit (gate), Turnstile (verifyTurnstile, lib/turnstile.ts) and the mobile + last-name identity match (findApplicationByIdentity); the write touches only the matched
//   applicant's own hired row (status double-lock on the update).
export async function POST(req: Request): Promise<NextResponse> {
  let body: any
  try {
    body = await req.json()
  } catch {
    return json({ ok: false, error: 'bad_request' }, 400)
  }

  const v = await verifyApplicantWrite(req, 'applicant_offer_accept', body)
  if (!v.ok) {
    if (v.code === 'rate_limited') {
      return json(
        { ok: false, error: 'rate_limited', retryAfter: v.retryAfter },
        429,
        { 'Retry-After': String(v.retryAfter) },
      )
    }
    if (v.code === 'verify_failed') {
      return json({ ok: false, error: 'verification_failed' }, 403)
    }
    // invalid / not_found → generic (enumeration-safe)
    return json({ ok: false, error: 'not_available' }, 200)
  }

  const app = v.application

  // Only hired applicants may accept an offer.
  if (app.status !== 'hired') {
    return json({ ok: false, error: 'not_available' }, 200)
  }

  const meta = (app.meta ?? {}) as Record<string, any>

  // Idempotent: already accepted → return success without a second write.
  if (meta.offer_accepted) {
    return json({ ok: true, alreadyAccepted: true }, 200)
  }

  // Stamp meta.offer_accepted with the ISO timestamp.
  const nextMeta = { ...meta, offer_accepted: { at: new Date().toISOString() } }
  const admin = createAdminClient()
  const { error } = await (admin as any)
    .from('website_applications')
    .update({ meta: nextMeta })
    .eq('id', app.id)
    .eq('status', 'hired') // double-lock: only update if still hired

  if (error) {
    console.error('[public/applicant-status/accept-offer] update failed', error)
    return json({ ok: false, error: 'could_not_save' }, 500)
  }

  return json({ ok: true, alreadyAccepted: false }, 200)
}
