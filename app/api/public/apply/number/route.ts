// app/api/public/apply/number/route.ts
//
// PUBLIC (no auth): a remembered phone takes today's number with the room code. Order: cookie → session → per-session
// limit → applicant_take_number. Never sets a cookie.

import type { NextRequest } from 'next/server'
import { gate } from '@/lib/rate-limit/wrap'
import { createAdminClient } from '@/lib/supabase/admin'
import { applyJson, readTokenHash, refusalReply, stateAfterNumber } from '@/lib/applicants/session'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// authz-ok: public-by-design — a job applicant has no account: the phone's own cookie (checked by the database), a
// per-session rate limit and today's room code; the reply carries no status and no record id.
export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => null)) as { code?: unknown } | null
    const code = body?.code
    if (typeof code !== 'string' || !/^\d{4}$/.test(code)) {
      return applyJson({ ok: false, error: 'invalid', field: 'code' }, 400)
    }

    const hash = readTokenHash(req)
    if (!hash) return refusalReply('no_session')

    const supabase = createAdminClient()
    const session = await supabase.rpc('applicant_session_id', { p_token_hash: hash })
    if (session.error) {
      console.error('[public/apply/number] session lookup failed', { code: session.error.code })
      return applyJson({ ok: false, error: 'try_again' }, 500)
    }
    if (!session.data) return refusalReply('no_session')

    const limit = await gate('apply_number', `session:${session.data}`)
    if (!limit.allowed) return applyJson({ ok: false, error: 'rate_limited' }, 429)

    const { data, error } = await supabase.rpc('applicant_take_number', { p_token_hash: hash, p_code: code })
    if (error) {
      console.error('[public/apply/number] failed', { code: error.code })
      return applyJson({ ok: false, error: 'try_again' }, 500)
    }
    if (data?.result !== 'ok') return refusalReply(data?.result)

    return applyJson({ ok: true, state: await stateAfterNumber(hash, data) })
  } catch (error) {
    console.error('[public/apply/number] failed', { error })
    return applyJson({ ok: false, error: 'try_again' }, 500)
  }
}
