import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'

// Invite-drive funnel: sent → clicked (first engagement: landing-route click
// or code request, clicked_at) → linked (consumed_at, i.e. profile linked).
// "clicked" also counts consumed rows with no clicked_at — OTP entry can
// consume an invite without ever touching the landing route.
export interface InviteFunnel {
  sent: number
  clicked: number
  linked: number
  /** expired with zero engagement — the re-invite wave candidates */
  expiredUnclicked: number
}

export async function getInviteFunnel(): Promise<InviteFunnel> {
  const admin = createAdminClient()
  const nowIso = new Date().toISOString()
  const base = () => (admin as any).from('training_invites').select('id', { count: 'exact', head: true })
  // A count that did not load throws, never a 0. An error-less status 0 reply is a network failure.
  const count = async (query: any): Promise<number> => {
    const r = await query
    if (r.error || r.status === 0 || r.count == null) throw new Error('The invite figures read did not load', { cause: r.error })
    return r.count
  }
  const [sent, clicked, linked, expiredUnclicked] = await Promise.all([
    count(base()),
    count(base().or('clicked_at.not.is.null,consumed_at.not.is.null')),
    count(base().not('consumed_at', 'is', null)),
    count(base().is('consumed_at', null).is('clicked_at', null).lt('expires_at', nowIso)),
  ])
  return { sent, clicked, linked, expiredUnclicked }
}
