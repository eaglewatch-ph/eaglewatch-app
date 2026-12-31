// app/api/public/apply/register/route.ts
//
// PUBLIC (no auth): a phone signs up and gets today's number. Order: check the fields → per-IP limit → Turnstile →
// applicant_register (which checks the room code) → cookie. The limiter and Turnstile let people through when their
// own service is down.

import type { NextRequest } from 'next/server'
import { getClientIp } from '@/lib/rate-limit/ip'
import { gate } from '@/lib/rate-limit/wrap'
import { verifyTurnstile } from '@/lib/turnstile'
import { createAdminClient } from '@/lib/supabase/admin'
import { CONSENT_VERSION } from '@/lib/applicants/copy'
import { parseRegister } from '@/lib/applicants/validate'
import { applyJson, newToken, refusalReply, setPhoneCookie, stateAfterNumber } from '@/lib/applicants/session'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// authz-ok: public-by-design — a job applicant has no account: per-IP rate limit (gate), Turnstile and today's room code;
// the reply is the same for a new and a known person, and carries no status.
export async function POST(req: NextRequest) {
  try {
    // never log a body that would not parse: the parse error quotes what was typed
    const parsed = parseRegister(await req.json().catch(() => null))
    if (!parsed.ok) return applyJson({ ok: false, error: 'invalid', field: parsed.field }, 400)
    const input = parsed.value

    const ip = getClientIp(req)
    const limit = await gate('apply_register', `ip:${ip ?? 'unknown'}`)
    if (!limit.allowed) return applyJson({ ok: false, error: 'rate_limited' }, 429)

    const human = await verifyTurnstile(input.turnstileToken, ip)
    if (!human.ok) return applyJson({ ok: false, error: 'verification_failed' }, 403)

    const { token, hash } = newToken()
    const { data, error } = await createAdminClient().rpc('applicant_register', {
      p_first: input.firstName,
      p_last: input.lastName,
      p_cell: input.cell,
      p_position: input.position,
      p_consent_version: CONSENT_VERSION,
      p_code: input.code,
      p_token_hash: hash,
    })
    if (error) {
      console.error('[public/apply/register] failed', { code: error.code })
      return applyJson({ ok: false, error: 'try_again' }, 500)
    }
    if (data?.result !== 'ok') return refusalReply(data?.result)

    const res = applyJson({ ok: true, state: await stateAfterNumber(hash, data) })
    setPhoneCookie(res, token)
    return res
  } catch (error) {
    console.error('[public/apply/register] failed', { error })
    return applyJson({ ok: false, error: 'try_again' }, 500)
  }
}
