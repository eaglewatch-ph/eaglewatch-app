// app/api/ai-grammar/filing-kinds/route.ts
// POST {} -> { kinds: GrammarKind[] }: the filing kinds that are on for the caller. A route handler
// for the same reason as ../filing and the 3a routes (Next serialises Server Actions through one client
// queue). Any failure answers an EMPTY list — "no step" — never an error page.
import { getFilingStepKinds } from '@/lib/ai-grammar/filing-kinds'
import { isNextControlFlowError } from '@/lib/pdf/error-response'
import { json, rejectUnsafeRequest } from '@/lib/http/route-guard'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

// authz-ok: delegates to getFilingStepKinds (lib/ai-grammar/filing-kinds.ts), which calls assertActiveAccount (fresh
//   is_active_user() via the caller's session) and returns [] otherwise; the result is only which grammar switches are on. CSRF: rejectUnsafeRequest below.
export async function POST(request: Request) {
  const blocked = rejectUnsafeRequest(request)
  if (blocked) return blocked
  try {
    return json({ kinds: await getFilingStepKinds() })
  } catch (e) {
    if (!isNextControlFlowError(e)) console.error('[ai-grammar] filing-kinds route failed', e)
    return json({ kinds: [] })
  }
}
