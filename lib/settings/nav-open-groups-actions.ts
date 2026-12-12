'use server'

// lib/settings/nav-open-groups-actions.ts
import { createClient } from '@/lib/supabase/server'
import { sanitizeNavOpenGroups } from './nav-open-groups'
import { guardOwnPrefWrite } from './pref-write-guard'

/**
 * Save the sidebar groups the signed-in person keeps open (their own row).
 * No revalidate on purpose: the sidebar already shows the new state, and a
 * revalidate would make this action's response re-render the whole route the
 * person is standing on (the "laggy button" trap).
 */
// authz-ok: self-scoped — guardOwnPrefWrite (ownerId must equal auth user, refused while impersonating); upsert keyed user_id: user.id; RLS user_preferences_self_all admits only the caller's own row.
export async function saveNavOpenGroups(ownerId: string, groups: string[]): Promise<{ ok?: true; error?: string }> {
  const clean = sanitizeNavOpenGroups(groups)
  if (!clean) return { error: 'Invalid groups' }
  const sb: any = await createClient()
  const g = await guardOwnPrefWrite(sb, ownerId)
  if ('error' in g) return { error: g.error }
  const { error } = await sb
    .from('user_preferences')
    .upsert({ user_id: g.userId, nav_open_groups: clean }, { onConflict: 'user_id' })
  if (error) return { error: 'Could not save the sidebar groups' }
  return { ok: true }
}

/** Settings → Display → Reset sidebar: back to "never customised" (NULL). */
// authz-ok: self-scoped — same guardOwnPrefWrite + own-row upsert as saveNavOpenGroups.
export async function resetNavOpenGroups(ownerId: string): Promise<{ ok?: true; error?: string }> {
  const sb: any = await createClient()
  const g = await guardOwnPrefWrite(sb, ownerId)
  if ('error' in g) return { error: g.error }
  const { error } = await sb
    .from('user_preferences')
    .upsert({ user_id: g.userId, nav_open_groups: null }, { onConflict: 'user_id' })
  if (error) return { error: 'Could not reset the sidebar' }
  return { ok: true }
}
