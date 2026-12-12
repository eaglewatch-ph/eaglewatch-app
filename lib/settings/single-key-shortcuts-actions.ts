'use server'

// lib/settings/single-key-shortcuts-actions.ts
import { createClient } from '@/lib/supabase/server'
import { guardOwnPrefWrite } from './pref-write-guard'

/**
 * Save whether the signed-in person's single-key (character) shortcuts are on
 * (their own row). No revalidate on purpose: the provider already shows the new
 * state, and a revalidate would make this action's response re-render the
 * whole route the person is standing on (the "laggy button" trap).
 */
// authz-ok: self-scoped — guardOwnPrefWrite (ownerId must equal auth user, refused while impersonating); upsert keyed user_id: user.id; RLS user_preferences_self_all admits only the caller's own row.
export async function saveSingleKeyShortcuts(ownerId: string, enabled: boolean): Promise<{ ok?: true; error?: string }> {
  if (typeof enabled !== 'boolean') return { error: 'Invalid setting' }
  const sb: any = await createClient()
  const g = await guardOwnPrefWrite(sb, ownerId)
  if ('error' in g) return { error: g.error }
  const { error } = await sb
    .from('user_preferences')
    .upsert({ user_id: g.userId, single_key_shortcuts: enabled }, { onConflict: 'user_id' })
  if (error) return { error: 'Could not save the shortcut setting' }
  return { ok: true }
}
