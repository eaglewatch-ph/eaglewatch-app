// lib/ai-grammar/pilot.ts
// Who counts as "pilot" for the AI grammar switches (issue #2546): super admins AND the accounts on
// ai_grammar_pilot_testers. Guard-only filing forms (UIR filing) can never be opened by a super admin, so
// pilot used to be unreachable there. Service role only — the table has no session grants.
import 'server-only'
import { cache } from 'react'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import type { GrammarMode } from './modes'

type PilotAccess = { userId?: string; isSuperAdmin?: boolean; isActive?: boolean } | null | undefined

// One read per user per request (React cache), however many fields or switches ask. Fails CLOSED: a missing
// service-role client or a failed read means "not a tester".
const testerLookup = cache(async (userId: string): Promise<boolean> => {
  if (!hasAdminClient()) return false
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (createAdminClient() as any)
    .from('ai_grammar_pilot_testers').select('user_id').eq('user_id', userId).maybeSingle()
  return !error && !!data
})

/** Super admin, or an ACTIVE account on the tester list. */
export async function isPilotUser(access: PilotAccess): Promise<boolean> {
  if (!access) return false
  if (access.isSuperAdmin) return true
  if (!access.userId || !access.isActive) return false
  return testerLookup(access.userId)
}

/** modeAllows with the pilot audience widened to testers: 'on' ⇒ everyone, 'off' ⇒ nobody, 'pilot' ⇒ isPilotUser.
 *  The tester lookup only runs for a non-super-admin under 'pilot'. */
export async function modeAllowsUser(mode: GrammarMode, access: PilotAccess): Promise<boolean> {
  if (mode === 'on') return true
  if (mode !== 'pilot') return false
  return isPilotUser(access)
}
