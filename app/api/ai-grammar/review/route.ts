// app/api/ai-grammar/review/route.ts
//
// POST { kind, id } -> the GrammarReviewView getGrammarReview(kind, id) returns.
// A route handler, NOT a Server Action, on purpose (3a Codex C1; since 3d-2 getGrammarReview lives in the
// non-'use server' lib/ai-grammar/review-entry.ts, so it is not callable as an action at all): the review
// may reserve budget and make a paid model call (25 s timeout, primary + refusal
// fallback => up to ~50 s) and Next serializes Server Actions through one client
// queue, so as an action it held up every other action on the page (Send email,
// Save, Resolve …). The SAME function runs here, every gate unchanged
// (assertActiveAccount, the ai_grammar_review rate limit, switch / pilot,
// assertCanEditCi / assertCanEditUir, keyless handling).
// Signed out: a missing session is answered as an `error` view with `signedOut`, never
// `hidden` — by the gate (no user) or, here, by a helper's redirect('/login') — so a
// transient auth hiccup cannot latch the reviewer's panel away (the panel's denial
// latch is for real denials only).
// CSRF: see lib/http/route-guard.ts — refused BEFORE any gate, rate limit
// or model call.
import { getGrammarReview } from '@/lib/ai-grammar/review-entry'
import { isNextControlFlowError } from '@/lib/pdf/error-response'
import { isLoginRedirect, json, readJsonObject, rejectUnsafeRequest } from '@/lib/http/route-guard'
import { SIGNED_OUT } from '@/lib/ai-grammar/signed-out'

export const dynamic = 'force-dynamic'
// Same ceiling the dashboard segment gives the page's actions today
// (app/dashboard/layout.tsx); the 90 s in-flight window assumes it.
export const maxDuration = 60

// authz-ok: delegates to getGrammarReview (securityassistant/_shared/ai-grammar-actions.ts) -> gateReportInner, which calls
//   assertActiveAccount then assertCanEditCi / assertCanEditUir before any read or model call. CSRF: rejectUnsafeRequest below.
export async function POST(request: Request) {
  const blocked = rejectUnsafeRequest(request)
  if (blocked) return blocked
  const body = await readJsonObject(request)
  const { kind, id } = body ?? {}
  if (typeof kind !== 'string' || typeof id !== 'string' || kind.length > 16 || id.length > 64) {
    return json({ error: 'Bad request.' }, 400)
  }
  try {
    return json(await getGrammarReview(kind, id))
  } catch (e) {
    // A redirect thrown by an auth helper must never become an HTML redirect page.
    // To /login = the session ended mid-request: an error the panel can recover from
    // (hidden would latch it away). Any other control-flow throw (a redirect to
    // /dashboard = a real permission denial, notFound, the http-error fallback) is hidden.
    if (isLoginRedirect(e)) return json({ status: 'error', message: SIGNED_OUT, signedOut: true })
    if (isNextControlFlowError(e)) return json({ status: 'hidden' })
    console.error('[ai-grammar] review route failed', e)
    return json({ status: 'error', message: "Couldn't check grammar right now." })
  }
}
