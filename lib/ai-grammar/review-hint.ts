// lib/ai-grammar/review-hint.ts
//
// The ONE server-side HINT behind the AI-review UI of both report kinds (CI 3a, UIR 3c): does the kind's
// review switch admit this viewer (modeAllowsUser, same super-admin + pilot-tester source as the server actions) AND does the
// 'reports-sa' classification EDIT axis pass (the same requireSectionEdit that assertCanEditCi /
// assertCanEditUir apply)? It only decides whether the UI bothers to paint / call — getGrammarReview,
// getGrammarHistory and getGrammarPendingCounts keep their own gates. It never redirects or throws
// (requireSectionEdit returns a result), so a viewer who simply can't review still sees the page normally.
// The row rule (CI submitter/assignee) and the SA/admin identity check (UIR requireSaOrAdmin) are NOT repeated
// here: the pages gate them, and the actions keep their own gates, so this stays a hint. Fails CLOSED.
import 'server-only'
import { getGrammarModes } from '@/lib/ai-grammar/settings'
import { modeAllowsUser } from '@/lib/ai-grammar/pilot'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { requireSectionEdit } from '@/lib/admin-rbac/require'

export async function reviewHint(modeKey: 'uir_review' | 'ci_review'): Promise<boolean> {
  try {
    const [modes, access, editGate] = await Promise.all([
      getGrammarModes(),
      getAdminAccess(),
      requireSectionEdit('reports-sa'),
    ])
    return editGate.ok && (await modeAllowsUser(modes[modeKey], access))
  } catch {
    return false
  }
}
