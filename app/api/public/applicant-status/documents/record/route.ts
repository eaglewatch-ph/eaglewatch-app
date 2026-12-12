// app/api/public/applicant-status/documents/record/route.ts
//
// PUBLIC (no auth) endpoint: record a successfully uploaded document in
// website_applications.meta.documents[] (PR6d-4 §5.4 / upload mechanism step 3).
//
// Security boundaries:
//   - Rate-limited per IP (applicant_documents_upload: 20/min) before any DB work.
//   - Cloudflare Turnstile verification (skipped with no key in dev/preview/CI; rejects in production when the key is missing).
//   - Two-field identity check (mobile last-10 + last-name substring).
//   - Must have status === 'hired'; any other status → generic not_available.
//   - Path MUST start with `${app.id}/` — blocks cross-applicant writes.
//   - Object existence is confirmed via storage.list() before recording
//     (prevents dangling refs if the browser PUT failed silently).
//   - Deduplicated by path (idempotent on re-submit).
//   - Enforces < MAX_DOCS cap server-side (defence-in-depth; sign also checks).
//   - Meta written via service-role only (anon client cannot write meta).
//   - Never returns PII.
//   - runtime='nodejs', dynamic='force-dynamic' — no caching.

import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { verifyApplicantWrite } from '@/lib/website-leads/applicant-identity'
import { maxForDocType, safeDocFilename, isApplicantDocType } from '@/lib/website-leads/applicant-documents'
import { isPathUnderScope } from '@/lib/storage/path-scope'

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
//   rate limit (gate), Turnstile (verifyTurnstile, lib/turnstile.ts) and the mobile + last-name identity match (findApplicationByIdentity); the write is confined to the matched
//   applicant's own record.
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

  // Only hired applicants may record documents.
  if (app.status !== 'hired') {
    return json({ ok: false, error: 'not_available' }, 200)
  }

  const type = typeof body.type === 'string' ? body.type : ''
  const path = typeof body.path === 'string' ? body.path : ''
  const displayName = safeDocFilename(typeof body.name === 'string' ? body.name : 'file')

  // The recorded type must be a known slot.
  if (!isApplicantDocType(type)) {
    return json({ ok: false, error: 'invalid_type' }, 200)
  }

  // Critical: path MUST be under THIS application's own <id>/<type>/ prefix.
  // Rejects cross-applicant writes AND mismatched type/path spoofing.
  //
  // This is a PUBLIC route, so the check states its invariant at the gate
  // rather than leaning on the storage `list` below to reject a traversal
  // incidentally. isPathUnderScope rejects `..`, `.`, `//`, a leading slash and
  // backslashes outright — same definition the signed-URL minters use.
  if (!isPathUnderScope(path, `${app.id}/${type}`)) {
    return json({ ok: false, error: 'invalid_path' }, 400)
  }

  const admin = createAdminClient()

  // Confirm the object actually exists in storage before recording.
  // This prevents dangling refs when a browser PUT failed silently.
  const folder = `${app.id}/${type}`
  const objName = path.slice(folder.length + 1) // strip "<id>/<type>/"
  const { data: listed } = await (admin as any)
    .storage
    .from('applicant-documents')
    .list(folder, { search: objName, limit: 100 })

  const exists =
    Array.isArray(listed) &&
    listed.some((o: any) => `${folder}/${o.name}` === path)

  if (!exists) {
    return json({ ok: false, error: 'upload_not_found' }, 200)
  }

  // Read current meta (already fetched during identity verification).
  const meta = (app.meta ?? {}) as Record<string, any>
  const docs: any[] = Array.isArray(meta.documents) ? meta.documents : []

  // Idempotent: already recorded for this path.
  if (docs.some((d) => d?.path === path)) {
    return json({ ok: true, documentCount: docs.length }, 200)
  }

  // Per-type cap enforcement (defence-in-depth; sign already checks).
  const countForType = docs.filter((d) => d?.type === type).length
  if (countForType >= maxForDocType(type)) {
    return json({ ok: false, error: 'too_many' }, 200)
  }

  // Append the document record (carries its slot type).
  const nextDocs = [...docs, { type, path, name: displayName, at: new Date().toISOString() }]
  const { error } = await (admin as any)
    .from('website_applications')
    .update({ meta: { ...meta, documents: nextDocs } })
    .eq('id', app.id)

  if (error) {
    console.error('[public/applicant-status/documents/record] update failed', error)
    return json({ ok: false, error: 'could_not_save' }, 500)
  }

  return json({ ok: true, documentCount: nextDocs.length }, 200)
}
