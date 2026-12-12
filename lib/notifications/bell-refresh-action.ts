'use server'

import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { readBellData, type BellData } from './bell-data'
import { primeBellCache } from './bell-cache'

// Targeted refresh for the layout bell: the realtime subscription calls this
// instead of router.refresh(), so a new notification updates the bell alone
// rather than re-running the whole layout tree (nav_counts,
// pending_users_count, sidebar head-counts) in every open admin tab.
// RLS scopes everything to the caller (invoker RPC + invoker view).
// authz-ok: self-scoped — reads v_notification_center, a security_invoker view whose
// personal/supervisor branches carry WHERE recipient_id = auth.uid() / recipient_user_id =
// auth.uid(), and whose admin branch inherits admin_notifications' own RLS.
export async function refreshBellData(): Promise<BellData | null> {
  try {
    const user = await getAuthUser()
    if (!user) return null
    const supabase = await createClient()
    // Always reads live — this is the path realtime uses, so it must not serve
    // a cached value. Priming the cache with the result keeps the next layout
    // render consistent with what the bell is already showing.
    const data = await readBellData(supabase as any)
    primeBellCache(user.id, data)
    return data
  } catch {
    return null
  }
}
