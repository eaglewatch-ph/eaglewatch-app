// lib/training/invite-consume.ts
import 'server-only'
import { createClient } from '@/lib/supabase/server'

export type ConsumeOutcome = 'linked' | 'already_active' | 'invalid' | 'mismatch' | 'account_exists' | 'error'

export async function consumeTrainingInvite(rawToken: string): Promise<ConsumeOutcome> {
  if (!rawToken) return 'invalid'

  // The database checks the invite (hash, invited login, unconsumed, unexpired), derives the employee's code and name, links, and marks the
  // invite consumed in the same transaction; the caller cannot name the employee.
  const supabase = await createClient()
  const { data: link, error } = await (supabase as unknown as {
    rpc: (fn: string, args: Record<string, unknown>) => Promise<{
      data: { outcome: string; employee_id: string | null; invite_employee_id?: string } | null; error: { message: string } | null
    }>
  }).rpc('link_profile_via_training_invite', { p_token: rawToken })
  if (error || !link) return 'error'

  if (link.outcome === 'invalid') return 'invalid'
  if (link.outcome === 'already_consumed') return 'already_active'
  // R5-B1: the signed-in login is a self sign-up (a stranger's password may open it): nothing was linked and the invite is still live
  if (link.outcome === 'self_signup') return 'account_exists'

  if (link.outcome === 'already_active') return 'already_active'
  if (link.outcome !== 'linked') return 'error'
  if (link.employee_id && link.employee_id !== link.invite_employee_id) return 'mismatch'

  return 'linked'
}
