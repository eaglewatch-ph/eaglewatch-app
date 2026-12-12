// app/api/ai-grammar/ci-rates/route.ts
//
// POST { from, toExclusive } -> what getCiSaCorrectionRates(range) returns. A route handler, NOT a
// Server Action, for the same reason as ./review and ./pending-counts (3a Codex C1): the statistics page runs
// its tiered loads as Server Actions through Next's ONE client queue, and the rates RPC aggregates every
// SA over up to 400 days — as an action it would hold the tiers up. Same gates as uir-rates plus the CI review
// switch (staff only, reports-sa view, reports-admin view for admins, scope from SaAccess); CSRF guard first.
import { getCiSaCorrectionRates } from '@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions'
import { isNextControlFlowError } from '@/lib/pdf/error-response'
import { isLoginRedirect, json, readJsonObject, rejectUnsafeRequest } from '@/lib/http/route-guard'
import { SIGNED_OUT } from '@/lib/ai-grammar/signed-out'
import { validPeriodParams } from '@/lib/datetime/pht'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

// authz-ok: delegates to getCiSaCorrectionRates (securityassistant/_shared/ai-grammar-actions.ts), which calls assertActiveAccount
//   then resolveRatesScope (lib/ai-grammar/rates-scope.ts: requireSaOrAdmin + requireSectionView reports-sa / reports-admin, deny otherwise),
//   and narrows to the CI reports the viewer's own RLS can read, before its service-role RPC. CSRF: rejectUnsafeRequest below.
export async function POST(request: Request) {
  const blocked = rejectUnsafeRequest(request)
  if (blocked) return blocked
  const body = await readJsonObject(request)
  const { from, toExclusive } = body ?? {}
  if (typeof from !== 'string' || typeof toExclusive !== 'string' || from.length > 10 || toExclusive.length > 10) {
    return json({ error: 'Bad request.' }, 400)
  }
  // Both must be REAL calendar days (2026-02-31 is not) and the window at least one day. The 400-day cap stays in the action.
  if (!validPeriodParams(from, toExclusive, Infinity) || toExclusive <= from) {
    return json({ error: 'Bad request.' }, 400)
  }
  try {
    return json(await getCiSaCorrectionRates({ from, toExclusive }))
  } catch (e) {
    if (isLoginRedirect(e)) return json({ error: SIGNED_OUT })
    if (isNextControlFlowError(e)) return json({ ok: true, data: [] })   // a real permission denial reads as "no data"
    console.error('[ai-grammar] ci-rates route failed', e)
    return json({ error: "Couldn't load correction rates. Try again." })
  }
}
