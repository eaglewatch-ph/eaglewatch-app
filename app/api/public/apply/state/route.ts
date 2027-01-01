// app/api/public/apply/state/route.ts
//
// PUBLIC (no auth): the phone's poll. No cookie → `none` marked `noCookie` with today's Manila queue day, without
// touching the database. Reads only, never sets a cookie.

import type { NextRequest } from 'next/server'
import { applyJson, readLimitedApplyState, readTokenHash } from '@/lib/applicants/session'
import { todayPHT } from '@/lib/datetime/pht'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

// authz-ok: public-by-design — answers only the phone's own cookie (checked by the database), per-session rate limit;
// first name, number, line and table, never a status or a record id.
export async function GET(req: NextRequest) {
  try {
    const hash = readTokenHash(req)
    if (!hash) return applyJson({ ok: true, state: { kind: 'none', noCookie: true, day: todayPHT() } })

    const state = await readLimitedApplyState(hash)
    if (state === 'rate_limited') return applyJson({ ok: false, error: 'rate_limited' }, 429)
    if (!state) return applyJson({ ok: false, error: 'try_again' }, 500)
    return applyJson({ ok: true, state })
  } catch (error) {
    console.error('[public/apply/state] failed', { error })
    return applyJson({ ok: false, error: 'try_again' }, 500)
  }
}
