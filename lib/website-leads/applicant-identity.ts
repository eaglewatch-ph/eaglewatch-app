// lib/website-leads/applicant-identity.ts
// Shared identity verification for public applicant write routes (PR6d-4). Server-only.
//
// Exports:
//   findApplicationByIdentity — mirrors the lookup route's DB matching exactly
//   verifyApplicantWrite      — full guard pipeline: rate-limit → Turnstile → identity lookup
//
// Identity matching mirrors app/api/public/applicant-status/route.ts:
//   - Coarse DB filter: full_name ILIKE '%<escaped lastName>%' (newest-first, LIMIT 50)
//   - ILIKE wildcards in lastName are escaped: \\ % _  → prevents injection
//   - Refinement in JS: normalizeMobile(row.mobile) === normalizeMobile(input.mobile)
//   - Request body field names: mobile (string), lastName (camelCase), turnstileToken
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { verifyTurnstile } from '@/lib/turnstile'
import { gate } from '@/lib/rate-limit/wrap'
import type { RateLimitName } from '@/lib/rate-limit/limits'
import { getClientIp } from '@/lib/rate-limit/ip'
import { normalizeMobile } from './applicant-status'

export type ApplicantRow = {
  id: string
  status: string
  full_name: string
  mobile: string
  lang: string
  email: string | null
  meta: Record<string, unknown>
  created_at: string
}

/**
 * Mirror of the lookup route's DB matching.
 * Coarse-filters by last name in DB (ILIKE, LIMIT 50), then refines by
 * normalized mobile in JS — identical strategy to the GET route so lookup
 * and write routes are always consistent.
 *
 * Returns the full row (id, status, full_name, mobile, lang, email, meta)
 * or null when there is no match or inputs are empty.
 */
export async function findApplicationByIdentity(
  admin: ReturnType<typeof createAdminClient>,
  input: { mobile: string; lastName: string },
): Promise<ApplicantRow | null> {
  const lastName = input.lastName.trim()
  const wantMobile = normalizeMobile(input.mobile)
  if (!lastName || !wantMobile) return null

  // Escape ILIKE wildcards exactly as the lookup route does.
  const escaped = lastName.replace(/[\\%_]/g, (m) => '\\' + m)

  const { data, error } = await (admin as any)
    .from('website_applications')
    .select('id, status, full_name, mobile, lang, email, meta, created_at')
    .ilike('full_name', `%${escaped}%`)
    .order('created_at', { ascending: false })
    .limit(50)

  if (error || !data) return null

  // Newest-first; first matching row wins — same tie-break as the lookup route.
  const match = (data as any[]).find(
    (r) => normalizeMobile(r.mobile) === wantMobile,
  )
  return match ? (match as ApplicantRow) : null
}

export type VerifyOutcome =
  | { ok: true; ip: string | null; application: ApplicantRow }
  | { ok: false; code: 'rate_limited'; retryAfter: number }
  | { ok: false; code: 'verify_failed' }
  | { ok: false; code: 'invalid' }
  | { ok: false; code: 'not_found' }

/**
 * Full guard pipeline for a public applicant write route.
 * Order: rate-limit (per-IP) → Turnstile → validate fields → identity lookup.
 * Returns a discriminated VerifyOutcome.
 *
 * Body field names mirror the lookup route: mobile, lastName, turnstileToken.
 */
export async function verifyApplicantWrite(
  req: Request,
  rateName: RateLimitName,
  body: { mobile?: unknown; lastName?: unknown; turnstileToken?: unknown },
): Promise<VerifyOutcome> {
  // getClientIp is typed for NextRequest but the underlying headers API is the
  // same; cast as any (house pattern for stale types).
  const ip = getClientIp(req as any)

  const limit = await gate(rateName, `ip:${ip ?? 'unknown'}`)
  if (!limit.allowed) {
    return { ok: false, code: 'rate_limited', retryAfter: limit.retryAfter }
  }

  const token = typeof body.turnstileToken === 'string' ? body.turnstileToken : null
  const t = await verifyTurnstile(token, ip)
  if (!t.ok) return { ok: false, code: 'verify_failed' }

  const mobile = typeof body.mobile === 'string' ? body.mobile : ''
  const lastName = typeof body.lastName === 'string' ? body.lastName : ''
  if (!mobile.trim() || !lastName.trim()) return { ok: false, code: 'invalid' }

  const admin = createAdminClient()
  const application = await findApplicationByIdentity(admin, { mobile, lastName })
  if (!application) return { ok: false, code: 'not_found' }

  return { ok: true, ip, application }
}
