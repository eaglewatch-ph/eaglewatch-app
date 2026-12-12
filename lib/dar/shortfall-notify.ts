// lib/dar/shortfall-notify.ts
//
// The per-supervisor `dar.idof_shortfall` rows of a DAR submit. Writes through
// the service-role client: the cookie-client INSERT this replaced relied on the
// unrestricted `authenticated_insert` policy on `notifications`
// (20260518100500), which 20261012100100 drops. Never throws and never fails
// the DAR — the data is already committed, a dropped notification must not
// surface as a failed submit.
import 'server-only'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'

export const DAR_SHORTFALL_KIND = 'dar.idof_shortfall'

export async function insertSupervisorShortfallNotifications(
  recipientIds: Iterable<string>,
  payload: Record<string, unknown>,
): Promise<void> {
  const rows = Array.from(recipientIds).map(uid => ({
    recipient_id: uid,
    kind: DAR_SHORTFALL_KIND,
    payload,
  }))
  if (rows.length === 0) return
  if (!hasAdminClient()) {
    console.error('[dar/shortfall-notify] skipped: service-role client not configured')
    return
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (createAdminClient() as any).from('notifications').insert(rows)
    if (error) console.error('[dar/shortfall-notify] insert failed', { code: error.code, error })
  } catch (e) {
    console.error('[dar/shortfall-notify] insert threw', { error: e })
  }
}
