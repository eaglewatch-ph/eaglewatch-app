// app/api/ai-grammar/filing/route.ts
// POST <CheckFilingGrammarInput> -> CheckFilingGrammarResult. The filing-time check can reserve budget and
// make a paid model call (25 s timeout, up to ~50 s with the refusal fallback). As a Server Action it held
// up the form's own submit (Next runs every action on a page through one client queue — 3a Codex C1), so it
// is a route handler. checkFilingGrammar is UNCHANGED and carries every gate (assertActiveAccount, the
// ai_grammar_filing rate limit, request validation, the surface gate, the switch / pilot, key, budget).
// CSRF: lib/http/route-guard.ts — refused BEFORE any gate, rate limit or model call.
import { checkFilingGrammar, type CheckFilingGrammarInput } from '@/lib/ai-grammar/filing'
import { isNextControlFlowError } from '@/lib/pdf/error-response'
import { json, readJsonObject, rejectUnsafeRequest } from '@/lib/http/route-guard'

export const dynamic = 'force-dynamic'
// Same ceiling the dashboard segment gives the page's actions (app/dashboard/layout.tsx).
export const maxDuration = 60

// 60 segments × 20,000 chars is ~1.2 MB; anything past 2 MB is not a real request.
const MAX_BODY_BYTES = 2_000_000

// authz-ok: delegates to checkFilingGrammar (lib/ai-grammar/filing.ts), which runs assertActiveAccount (fresh is_active_user()
//   via the caller's session) before the rate limit, any budget reservation or model call, and fails closed to 'hidden'. CSRF: rejectUnsafeRequest below.
export async function POST(request: Request) {
  const blocked = rejectUnsafeRequest(request)
  if (blocked) return blocked
  const length = Number(request.headers.get('content-length') ?? 0)
  if (Number.isFinite(length) && length > MAX_BODY_BYTES) return json({ status: 'error' }, 413)
  const body = await readJsonObject(request)
  if (!body) return json({ status: 'error' }, 400)
  try {
    // checkFilingGrammar treats its input as unknown and shape-validates it itself.
    return json(await checkFilingGrammar(body as unknown as CheckFilingGrammarInput))
  } catch (e) {
    // A redirect thrown by an auth helper must never become an HTML redirect page.
    if (isNextControlFlowError(e)) return json({ status: 'hidden' })
    console.error('[ai-grammar] filing route failed', e)
    return json({ status: 'error' })
  }
}
