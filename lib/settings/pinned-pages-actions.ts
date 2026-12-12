'use server'

// lib/settings/pinned-pages-actions.ts
import { createClient } from '@/lib/supabase/server'
import { sanitizePinnedPages } from './pinned-pages'
import { guardOwnPrefWrite } from './pref-write-guard'

/** Save the person's favourite pages (their own row). No revalidate: the UI
 *  already shows the change, and a revalidate re-renders the whole route. */
// authz-ok: self-scoped — guardOwnPrefWrite (ownerId must equal auth user, refused while impersonating); upsert keyed user_id: user.id; RLS user_preferences_self_all admits only the caller's own row.
export async function savePinnedPages(ownerId: string, hrefs: string[]): Promise<{ ok?: true; error?: string }> {
  if (!Array.isArray(hrefs)) return { error: 'Invalid pages' }
  const sb: any = await createClient()
  const g = await guardOwnPrefWrite(sb, ownerId)
  if ('error' in g) return { error: g.error }
  const { error } = await sb
    .from('user_preferences')
    .upsert({ user_id: g.userId, pinned_pages: sanitizePinnedPages(hrefs) }, { onConflict: 'user_id' })
  if (error) return { error: "Couldn't save your favourites" }
  return { ok: true }
}
