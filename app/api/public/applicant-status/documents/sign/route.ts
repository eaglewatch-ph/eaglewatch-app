// app/api/public/applicant-status/documents/sign/route.ts
//
// PUBLIC (no auth) endpoint: mint a short-lived signed upload URL for an
// applicant document (PR6d-4 §5.4 / upload mechanism).
//
// Security boundaries:
//   - Rate-limited per IP (applicant_documents_upload: 20/min) before any DB work.
//   - Cloudflare Turnstile verification (skipped with no key in dev/preview/CI; rejects in production when the key is missing).
//   - Two-field identity check (mobile last-10 + last-name substring).
//   - Must have status === 'hired'; any other status → generic not_available.
//   - File is validated (MIME, size, count) before storage is touched.
//   - The signed upload URL is path-scoped + short-lived (Supabase default: ~60s).
//     The token authorizes the single PUT; no anon RLS INSERT policy is needed.
//   - Path is always under the verified application's own prefix: <id>/<rand>-<safe>.
//   - Never returns PII.
//   - runtime='nodejs', dynamic='force-dynamic' — no caching.

import { NextResponse } from 'next/server'
import { randomUUID } from 'node:crypto'
import { createAdminClient } from '@/lib/supabase/admin'
import { verifyApplicantWrite } from '@/lib/website-leads/applicant-identity'
import { validateUploadRequest, buildDocPath, isApplicantDocType } from '@/lib/website-leads/applicant-documents'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const ALLOW_ORIGIN = 'https://eaglewatch.ph'

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': ALLOW_ORIGIN,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  Vary: 'Origin',
}

function json(b: unknown, s = 200, e: Record<string, string> = {}): NextResponse {
  return NextResponse.json(b, { status: s, headers: { ...CORS_HEADERS, ...e } })
}

// authz-ok: public-by-design — CORS preflight, returns headers only.
export function OPTIONS(): NextResponse {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS })
}

// authz-ok: public-by-design — pre-session applicant write. verifyApplicantWrite (lib/website-leads/applicant-identity.ts) enforces the per-IP
//   rate limit (gate), Turnstile (verifyTurnstile, lib/turnstile.ts) and the mobile + last-name identity match (findApplicationByIdentity); the signed upload URL is path-scoped
//   to the matched applicant and only minted for a hired applicant.
export async function POST(req: Request): Promise<NextResponse> {
  let body: any
  try {
    body = await req.json()
  } catch {
    return json({ ok: false, error: 'bad_request' }, 400)
  }

  const v = await verifyApplicantWrite(req, 'applicant_documents_upload', body)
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

  // Only hired applicants may upload documents.
  if (app.status !== 'hired') {
    return json({ ok: false, error: 'not_available' }, 200)
  }

  // Validate the requested upload against type/MIME/size/per-type-count limits.
  const meta = (app.meta ?? {}) as Record<string, any>
  const docs: any[] = Array.isArray(meta.documents) ? meta.documents : []
  const type = typeof body.type === 'string' ? body.type : ''
  const name = typeof body.name === 'string' ? body.name : ''
  const contentType = typeof body.contentType === 'string' ? body.contentType : ''
  const size = typeof body.size === 'number' ? body.size : NaN

  // Narrow the slot type before it flows into the storage path.
  if (!isApplicantDocType(type)) {
    return json({ ok: false, error: 'invalid_type' }, 200)
  }
  const existingCountForType = docs.filter((d) => d?.type === type).length

  const check = validateUploadRequest({ type, name, contentType, size, existingCountForType })
  if (!check.ok) {
    return json({ ok: false, error: check.error }, 200)
  }

  // Build the storage path: <applicationId>/<type>/<rand8>-<safeName>
  // Always under this application's own prefix — no cross-applicant access.
  const path = buildDocPath(app.id, type, name, randomUUID().slice(0, 8))

  // Mint a short-lived signed upload URL via service-role.
  // The signed token authorizes a single PUT to this exact path; the bucket
  // is private with size/MIME caps as the storage-layer backstop.
  const admin = createAdminClient()
  const { data, error } = await (admin as any)
    .storage
    .from('applicant-documents')
    .createSignedUploadUrl(path)

  if (error || !data?.token) {
    console.error('[public/applicant-status/documents/sign] createSignedUploadUrl failed', error)
    return json({ ok: false, error: 'could_not_start_upload' }, 500)
  }

  return json({ ok: true, path: data.path ?? path, token: data.token }, 200)
}
