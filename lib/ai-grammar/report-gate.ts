// lib/ai-grammar/report-gate.ts
//
// The gate every per-report AI grammar entry runs FIRST: active account, per-user rate limit, kind/id
// shape, switch + pilot, service-role presence, then the report's own edit gate (assertCanEditCi /
// assertCanEditUir). Shared by the 'use server' apply / reject actions and by the route-only review
// entry (lib/ai-grammar/review-entry.ts). It lives in a plain server-only module so that importing it
// never makes anything a Server Action.
import 'server-only'
import { isNextControlFlowError } from '@/lib/pdf/error-response'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { assertActiveAccount } from '@/lib/ai-grammar/active'
import { SIGNED_OUT } from '@/lib/ai-grammar/signed-out'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { assertCanEditCi, assertCanEditUir } from '@/lib/reports/edit-gates'
import { isReviewKind, type ReviewKind, type SwitchKey } from '@/lib/ai-grammar/kinds'
import { modeAllowsUser } from '@/lib/ai-grammar/pilot'
import { isDenial } from '@/lib/ai-grammar/rates-scope'
import { getGrammarModes, grammarConfigured } from '@/lib/ai-grammar/settings'
import { hasAdminClient } from '@/lib/supabase/admin'
import type { GrammarReviewView } from '@/lib/ai-grammar/review'
import { UUID_RE } from '@/lib/uuid'

export const NOT_PERMITTED = "You don't have permission to change this report."
export type GrammarLimit = 'ai_grammar_review' | 'ai_grammar_write'
export const reviewSwitchKey = (kind: ReviewKind): SwitchKey => (kind === 'ci' ? 'ci_review' : 'uir_review')

// keyless: no ANTHROPIC_API_KEY (service-role client present). Owner decision:
// existing suggestions stay reviewable/approvable (apply/reject never call the
// model); only NEW model calls/reservations are impossible. Mirrors the
// budget-paused path (spec O2).
export type Gated = { ok: true; kind: ReviewKind; userId: string; eligible: boolean; keyless: boolean } | { ok: false; view: GrammarReviewView; error: string }

/** Active account, then switch + pilot + configuration, then the report's
 *  own edit gate. */
export async function gateReport(kindRaw: string, id: string, limitName: GrammarLimit): Promise<Gated> {
  try {
    return await gateReportInner(kindRaw, id, limitName)
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
    if (isDenial(e)) return { ok: false, view: { status: 'hidden' }, error: NOT_PERMITTED }
    throw e
  }
}

async function gateReportInner(kindRaw: string, id: string, limitName: GrammarLimit): Promise<Gated> {
  const hidden = (error: string): Gated => ({ ok: false, view: { status: 'hidden' }, error })
  const active = await assertActiveAccount()
  // An ended session is an ERROR the panel can recover from, not a denial: hidden
  // would latch the panel away for the life of the page. An inactive account stays hidden.
  if (!active.ok) {
    if (active.reason === 'signed_out') return { ok: false, view: { status: 'error', message: SIGNED_OUT, signedOut: true }, error: SIGNED_OUT }
    // A failed check is not a denial: `hidden` would latch the panel away for the life of the page over one blip.
    if (active.reason === 'unavailable') return { ok: false, view: { status: 'error', message: active.error }, error: active.error }
    return hidden(active.error)
  }
  // Per-user rate limit BEFORE anything that can reserve budget, call the model
  // or run the apply RPC (getGrammarReview may make a paid model call).
  const limit = await gate(limitName, `user:${active.userId}`, { userId: active.userId, resourceType: 'ai_grammar', resourceId: id })
  if (!limit.allowed) {
    const message = rateLimitError(limit, limitName).message
    return { ok: false, view: { status: 'error', message }, error: message }
  }
  if (!isReviewKind(kindRaw) || !UUID_RE.test(id)) return hidden('Unknown report.')
  const kind = kindRaw
  const [modes, access] = await Promise.all([getGrammarModes(), getAdminAccess()])
  if (!(await modeAllowsUser(modes[reviewSwitchKey(kind)], access))) return hidden('AI grammar check is off.')
  // No service-role client => fully not configured for everything (the store,
  // cached suggestions and the apply RPC all need it). A missing API key alone
  // only blocks NEW model calls (keyless).
  if (!hasAdminClient()) return { ok: false, view: { status: 'not_configured' }, error: 'AI grammar check is not configured.' }
  const keyless = !grammarConfigured()

  if (kind === 'ci') {
    const g = await assertCanEditCi(id)
    if (!g.ok) return hidden(g.error)
    return { ok: true, kind, userId: g.userId, eligible: g.row.status === 'resolved', keyless }
  }
  const g = await assertCanEditUir(id)
  if (!g.ok) return hidden(g.error)
  return { ok: true, kind, userId: g.access.userId, eligible: g.row.review_status === 'pending', keyless }
}
