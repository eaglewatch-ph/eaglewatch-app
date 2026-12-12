// lib/guard-guide/record-open.ts
//
// Counts "online opens" of the Guard Guide (the index and each topic) in guard_page_views, one row per user, page
// and PHT day. The write runs after the response (Next `after`), so it never delays the page, and
// recordGuardPageView swallows and logs its own failures. Not recorded for the admin tier (they preview and
// maintain the guide) nor under the admin "view as guard" preview. Call it only after the gates have passed.
import 'server-only'
import { after } from 'next/server'
import { isAdminRole } from '@/lib/roles'
import { createClient } from '@/lib/supabase/server'
import { recordGuardPageView } from '@/lib/page-views'

export function shouldRecordGuideOpen(roles: readonly string[] | null | undefined, previewGuard: boolean): boolean {
  return !previewGuard && !isAdminRole(roles)
}

export async function recordGuideOpen(args: {
  roles: readonly string[] | null | undefined
  previewGuard: boolean
  userId: string | null | undefined
  pageKey: string
}): Promise<void> {
  const { roles, previewGuard, userId, pageKey } = args
  if (!userId || !shouldRecordGuideOpen(roles, previewGuard)) return
  try {
    // The client reads the request cookies now, while the request is live; the write itself runs after the response.
    const supabase = await createClient()
    after(async () => {
      try {
        await recordGuardPageView(supabase, userId, pageKey)
      } catch (err) {
        console.warn('[guard-guide] open not recorded', { pageKey, error: err })
      }
    })
  } catch (err) {
    console.warn('[guard-guide] open not recorded', { pageKey, error: err })
  }
}
