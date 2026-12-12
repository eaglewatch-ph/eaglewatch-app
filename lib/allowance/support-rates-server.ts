// lib/allowance/support-rates-server.ts
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { SUPPORT_RATE_KEYS, resolveSupportRates, type SupportRates } from './support-rates'

/** Read the house rates for support roles from `app_settings`.
 *
 *  Always via the service-role client: `app_settings` is admin-RLS, and these
 *  rates are read from contexts that are not necessarily an admin session
 *  (the promotion-order render, the allowance review report). Reading through
 *  a caller-supplied client would silently return {} for a non-admin and make
 *  two surfaces disagree on the same supervisor's Standard.
 *
 *  Any failure resolves to {} — a missing default just means the Standard
 *  shows blank until someone sets it, which must never take a page down. */
export async function loadSupportRates(): Promise<SupportRates> {
  try {
    const sb = createAdminClient()
    const { data, error } = await (sb as any)
      .from('app_settings')
      .select('key, value')
      .in('key', Object.values(SUPPORT_RATE_KEYS))
    if (error) return {}
    return resolveSupportRates((data ?? []) as { key: string; value: string | null }[])
  } catch {
    return {}
  }
}
