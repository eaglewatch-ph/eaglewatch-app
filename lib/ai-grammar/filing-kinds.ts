// lib/ai-grammar/filing-kinds.ts
// Which filing kinds are switched on FOR THIS USER (master plan 3b item 1). Read by the form on
// mount, through POST /api/ai-grammar/filing-kinds (a route, not a Server Action — it runs while the
// form's own actions may fire).
//
// AUTHZ: this answers only the caller's OWN entitlement — the switch table plus their own
// super-admin flag / pilot-tester row — and reads no report. The per-surface gate (gateCiFiling … gateDarSupervisor)
// still runs inside every checkFilingGrammar call; this never replaces it. Gate = assertActiveAccount()
// (fresh is_active_user()) then a privilege read off getAdminAccess() (isSuperAdmin).
//
// It deliberately does NOT touch rateLimitGate('ai_grammar_filing'): that limit is consumed at the top
// of checkFilingGrammar, BEFORE the switch is read, so a host must learn a kind is Off from here and
// never call the check for it ("never call while Off").
import 'server-only'
import { assertActiveAccount } from './active'
import { getGrammarModes } from './settings'
import { isPilotUser } from './pilot'
import { GRAMMAR_KINDS, type GrammarKind, type SwitchKey } from './kinds'
import { getAdminAccess } from '@/lib/admin-rbac/access'

export async function getFilingStepKinds(): Promise<GrammarKind[]> {
  const active = await assertActiveAccount()
  if (!active.ok) return []
  const [modes, access] = await Promise.all([getGrammarModes(), getAdminAccess()])
  // Same rule as checkFilingGrammar: On ⇒ everyone, Pilot ⇒ super admins and pilot testers, Off ⇒ nobody.
  // This runs in a route handler, outside a render, so React cache() would not share the tester read between kinds:
  // resolve pilot membership ONCE, and only when some kind is in pilot, and give every kind the same answer.
  const modeOf = (k: GrammarKind) => modes[`${k}_filing` as SwitchKey]
  const pilot = GRAMMAR_KINDS.some((k) => modeOf(k) === 'pilot') ? await isPilotUser(access) : false
  return GRAMMAR_KINDS.filter((k) => modeOf(k) === 'on' || (modeOf(k) === 'pilot' && pilot))
}
