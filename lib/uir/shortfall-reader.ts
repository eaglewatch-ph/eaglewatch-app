// lib/uir/shortfall-reader.ts
import 'server-only'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import type { SaAccess } from '@/lib/auth'

/**
 * The client for `uir_shortfall_by_day` / `uir_shortfall_by_guard` (#405). A guard owes 2 UIRs per duty day at ANY site, but both RPCs are
 * SECURITY INVOKER, so on an SA's session row security hid a UIR filed at another SA's site and the day read short. A non-admin's calls
 * therefore run with the service role (an admin's stay on the session: row security hides nothing from them).
 *
 * RULE: counts only, these two RPCs only, and always with scope arrays (and covered-site dates) resolved on the server from the viewer's
 * gated access. With the service role those arrays are the ONLY thing limiting rows: never build them from ids in the URL
 * (p_store_id / p_guard_id only narrow).
 */
export function shortfallRpcClient(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  session: any,
  access: Pick<SaAccess, 'isAdmin'>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): any {
  return !access.isAdmin && hasAdminClient() ? createAdminClient() : session
}
