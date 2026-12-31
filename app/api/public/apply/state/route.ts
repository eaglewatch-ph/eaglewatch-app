// app/api/public/apply/state/route.ts
//
// PUBLIC (no auth): the phone's poll. No cookie → `none` without touching the database. Reads only, never sets a cookie.

import type { NextRequest } from 'next/server'
import { gate } from '@/lib/rate-limit/wrap'
import { createAdminClient } from '@/lib/supabase/admin'
import { applyJson, readApplyState, readTokenHash } from '@/lib/applicants/session'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// authz-ok: public-by-design — answers only the phone's own cookie (checked by the database), per-session rate limit;
// first name, number, line and table, never a status or a record id.
export async function GET(req: NextRequest) {
  try {
    const hash = readTokenHash(req)
    if (!hash) return applyJson({ ok: true, state: { kind: 'none' } })

    const session = await createAdminClient().rpc('applicant_session_id', { p_token_hash: hash })
    if (session.error) {
      console.error('[public/apply/state] session lookup failed', { code: session.error.code })
      return applyJson({ ok: false, error: 'try_again' }, 500)
    }
    if (!session.data) return applyJson({ ok: true, state: { kind: 'none' } })

    const limit = await gate('apply_state', `session:${session.data}`)
    if (!limit.allowed) return applyJson({ ok: false, error: 'rate_limited' }, 429)

    const state = await readApplyState(hash)
    if (!state) return applyJson({ ok: false, error: 'try_again' }, 500)
    return applyJson({ ok: true, state })
  } catch (error) {
    console.error('[public/apply/state] failed', { error })
    return applyJson({ ok: false, error: 'try_again' }, 500)
  }
}
