// lib/ai-grammar/uir-review-hint.ts
//
// Server-side HINT for UIR Statistics: whether to ask for per-guard AI rates at all. (The review hint for
// both report kinds is review-hint.ts.) Fails CLOSED and never throws, so the page always still renders.
import 'server-only'
import { getGrammarModes } from '@/lib/ai-grammar/settings'

/** Whether UIR Statistics should ask for per-guard AI rates at all: false while BOTH UIR switches are Off
 *  (no checks run, so the columns would only add an empty-looking table and a pointless request).
 *  Audience is still decided by getUirGuardCorrectionRates (staff + reports-admin view), not here. */
export async function uirAiRatesHint(): Promise<boolean> {
  try {
    const modes = await getGrammarModes()
    return modes.uir_review !== 'off' || modes.uir_filing !== 'off'
  } catch {
    return false
  }
}
