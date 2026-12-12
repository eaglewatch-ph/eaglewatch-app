// app/api/ai-grammar/pending-counts/route.ts
//
// POST { kind, ids } -> what getGrammarPendingCounts(kind, ids) returns. A route
// handler for the same reason as ./review (3a Codex C1): the queue side sheet
// fetches the count when it opens, and as a Server Action a send from the sheet
// waited behind it. Same function, same gates; CSRF guard first.
import { getGrammarPendingCounts } from '@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions'
import { isNextControlFlowError } from '@/lib/pdf/error-response'
import { PENDING_COUNT_MAX_IDS } from '@/lib/ai-grammar/config'
import { json, readJsonObject, rejectUnsafeRequest } from '@/lib/http/route-guard'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

// authz-ok: delegates to getGrammarPendingCounts (securityassistant/_shared/ai-grammar-actions.ts), which calls assertActiveAccount,
//   then for UIR requireSaOrAdmin + requireSectionEdit('reports-sa'), for CI an own/assigned-row filter. CSRF: rejectUnsafeRequest below.
export async function POST(request: Request) {
  const blocked = rejectUnsafeRequest(request)
  if (blocked) return blocked
  const body = await readJsonObject(request)
  const { kind, ids } = body ?? {}
  if (
    typeof kind !== 'string' || kind.length > 16 || !Array.isArray(ids) ||
    ids.length > PENDING_COUNT_MAX_IDS * 4 || !ids.every((x) => typeof x === 'string' && x.length <= 64)
  ) {
    return json({ error: 'Bad request.' }, 400)
  }
  try {
    return json(await getGrammarPendingCounts(kind, ids as string[]))
  } catch (e) {
    if (isNextControlFlowError(e)) return json({ ok: true, data: {} })
    console.error('[ai-grammar] pending-counts route failed', e)
    return json({ error: "Couldn't load pending AI suggestions. Try again." })
  }
}
