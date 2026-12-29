// lib/allowance/support-rates-server.ts
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { SUPPORT_RATE_KEYS, resolveSupportRates, type SupportRates } from './support-rates'

/** Read the house rates for support roles from `app_settings`; null = the read did not work (logged).
 *  For a screen that edits them: empty boxes over a lost read would delete the rates on save.
 *
 *  Always via the service-role client: `app_settings` is admin-RLS, and these
 *  rates are read from contexts that are not necessarily an admin session
 *  (the promotion-order render, the allowance review report). Reading through
 *  a caller-supplied client would silently return {} for a non-admin and make
 *  two surfaces disagree on the same supervisor's Standard. */
export async function readSupportRates(): Promise<SupportRates | null> {
  try {
    const sb = createAdminClient()
    const { data, error } = await (sb as any)
      .from('app_settings')
      .select('key, value')
      .in('key', Object.values(SUPPORT_RATE_KEYS))
    if (error) {
      console.error('[allowance-tiers] could not read the support rates', { code: error.code, error })
      return null
    }
    return resolveSupportRates((data ?? []) as { key: string; value: string | null }[])
  } catch (error) {
    console.error('[allowance-tiers] could not read the support rates', { error })
    return null
  }
}

/** For the pages that only show the rates: a read that did not work is {} — a missing default just means
 *  the Standard shows blank until someone sets it, which must never take a page down. */
export async function loadSupportRates(): Promise<SupportRates> {
  return (await readSupportRates()) ?? {}
}
