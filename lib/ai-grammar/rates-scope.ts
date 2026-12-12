// lib/ai-grammar/rates-scope.ts
//
// Who may see AI correction RATES / coaching, and which guards they cover. Moved verbatim out of
// ai-grammar-actions.ts so the actions and the server pages share ONE gate (owner decision 7: staff +
// `reports-admin` VIEW). A denial and "no data" return the same empty shape at the callers.
import 'server-only'
import { isNextControlFlowError } from '@/lib/pdf/error-response'
import { requireSectionView } from '@/lib/admin-rbac/require'
import { requireSaOrAdmin } from '@/lib/auth'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { getGrammarModes } from '@/lib/ai-grammar/settings'
import { modeAllowsUser } from '@/lib/ai-grammar/pilot'
import { uirAiRatesHint } from '@/lib/ai-grammar/uir-review-hint'

// requireSaOrAdmin THROWS 'Forbidden: …' for a role that may not act (e.g. a
// supervisor on a UIR); that is a denial, not an outage. The ONE copy: ai-grammar-actions.ts imports it (a
// 'use server' file may only export async functions, so it cannot live there).
export const isDenial = (e: unknown) => e instanceof Error && e.message.startsWith('Forbidden')

export type RatesScope =
  | { kind: 'deny' } // guard / supervisor / no reports-sa view / empty scope: an empty result
  | { kind: 'error'; error: string }
  | { kind: 'ok'; storeIds: string[] | null; detachmentIds: string[] | null }

/** Staff-only gate + the scope the RPC will receive. The RPCs treat
 *  (null, null) as ALL guards, so null is sent ONLY for an admin. A non-admin
 *  always sends two concrete arrays (undefined/null -> []); one whose scope
 *  is empty on BOTH axes is refused outright (fail closed) instead of relying
 *  on '{}' matching nothing. */
export async function resolveRatesScope(): Promise<RatesScope> {
  try {
    const access = await requireSaOrAdmin()
    const view = await requireSectionView('reports-sa')
    if (!view.ok) return { kind: 'deny' }
    // Owner decision: rates/coaching follow UIR Statistics permissions, which
    // gate admins on 'reports-admin' (uir/stats/page.tsx + actions.ts). SAs
    // (non-admin) are unaffected: requireSectionView only narrows admins.
    if (access.isAdmin) {
      const adminView = await requireSectionView('reports-admin')
      if (!adminView.ok) return { kind: 'deny' }
    }
    if (access.isAdmin) return { kind: 'ok', storeIds: null, detachmentIds: null }
    const storeIds = Array.isArray(access.storeIds) ? access.storeIds : []
    const detachmentIds = Array.isArray(access.detachmentIds) ? access.detachmentIds : []
    if (storeIds.length === 0 && detachmentIds.length === 0) return { kind: 'deny' }
    return { kind: 'ok', storeIds, detachmentIds }
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
    if (isDenial(e)) return { kind: 'deny' }
    // Hard rule h14: a constant message plus the Error object; a non-Error throw logs only a fixed tag (never its value).
    console.error('[ai-grammar] rates scope failed', e instanceof Error ? { error: e } : { tag: 'non-error-throw' })
    return { kind: 'error', error: "Couldn't load this right now." }
  }
}

/** Whether the UIR coaching surface should be asked for at all: a UIR AI switch is on (uirAiRatesHint) AND
 *  the viewer's rates scope resolves. A hint (the rates / coaching actions keep their own gates); never throws. */
export async function uirCoachingAudience(): Promise<boolean> {
  try {
    return (await uirAiRatesHint()) && (await resolveRatesScope()).kind === 'ok'
  } catch {
    return false
  }
}

/** Whether the CI per-SA rates surface should be asked for at all: the CI review switch admits this viewer
 *  (modeAllows, the same super-admin source as getCiSaCorrectionRates) AND the viewer's rates scope resolves.
 *  A hint (the rates action keeps its own gates); never throws. */
export async function ciRatesAudience(): Promise<boolean> {
  try {
    const [modes, access] = await Promise.all([getGrammarModes(), getAdminAccess()])
    if (!(await modeAllowsUser(modes.ci_review, access))) return false
    return (await resolveRatesScope()).kind === 'ok'
  } catch {
    return false
  }
}
