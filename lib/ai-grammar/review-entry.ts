// lib/ai-grammar/review-entry.ts
//
// The PAID review entry: getGrammarReview may reserve budget and call the model (allowModelCall: true).
// Deliberately NOT a 'use server' module — a Server Action is callable by id and Next serializes actions
// through one client queue, so the paid / slow call is reachable ONLY through the route handler
// app/api/ai-grammar/review/route.ts (the repo rule: paid or slow calls go through route handlers, never
// Server Actions). lib/ai-grammar/__tests__/model-call-contract.test.ts pins that no 'use server' file
// names, imports or reaches this module. Every gate runs in gateReport (lib/ai-grammar/report-gate.ts).
import 'server-only'
import { isNextControlFlowError } from '@/lib/pdf/error-response'
import { gateReport } from '@/lib/ai-grammar/report-gate'
import { buildGrammarReview, type GrammarReviewView } from '@/lib/ai-grammar/review'

export async function getGrammarReview(kind: string, id: string): Promise<GrammarReviewView> {
  try {
    const g = await gateReport(kind, id, 'ai_grammar_review')
    if (!g.ok) return g.view
    const ctx = { kind: g.kind, id, userId: g.userId, eligible: g.eligible }
    if (!g.keyless) return await buildGrammarReview(ctx, { allowModelCall: true })
    // Keyless view shape (for PR 3's UI): existing cached suggestions come back
    // as a normal 'ready' view (never a model call or reservation) flagged
    // `notConfigured: true` so the UI can say "AI checks are not configured —
    // existing suggestions only". With nothing cached to show, the plain
    // { status: 'not_configured' } view is returned.
    const view = await buildGrammarReview(ctx, { allowModelCall: false })
    if (view.status !== 'ready') return view
    return view.items.length > 0 ? { ...view, notConfigured: true } : { status: 'not_configured' }
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
    console.error('[ai-grammar] getGrammarReview failed', e)
    return { status: 'error', message: "Couldn't check grammar right now." }
  }
}
