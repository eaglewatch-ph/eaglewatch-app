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
  const [sent, clicked, linked, expiredUnclicked] = await Promise.all([
    base().then((r: any) => r.count ?? 0),
    base().or('clicked_at.not.is.null,consumed_at.not.is.null').then((r: any) => r.count ?? 0),
    base().not('consumed_at', 'is', null).then((r: any) => r.count ?? 0),
    base().is('consumed_at', null).is('clicked_at', null).lt('expires_at', nowIso).then((r: any) => r.count ?? 0),
  ])
  return { sent, clicked, linked, expiredUnclicked }
}
