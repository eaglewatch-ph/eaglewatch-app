// lib/dashboard/owner-announcements.ts
// Server actions for the Owner Announcements bar (V3 Tier 0).
'use server'
import { createClient } from '@/lib/supabase/server'
import { getAdminUserId } from './auth'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { getOrCreatePrefs } from './user-prefs'

export type OwnerAnnouncement = {
  id: string
  message: string
  created_at: string
  active: boolean
}

export async function getActiveAnnouncement(): Promise<OwnerAnnouncement | null> {
  // Used from server components AND callable as a server action.
  await getAdminUserId()  // role gate (also throws on missing user)
  const supabase = await createClient()
  const { data } = await (supabase as any)
    .from('owner_announcements')
    .select('id, message, created_at, active')
    .eq('active', true)
    .maybeSingle()
  return (data as OwnerAnnouncement | null) ?? null
}

export async function dismissAnnouncement(id: string): Promise<{ ok: true } | { error: string }> {
  const userId = await getAdminUserId()

  // Self-scoped dismiss write, one click per announcement.
  const limit = await gate('dashboard_pref_write', `user:${userId}`, {
    userId, resourceType: 'dashboard_user_prefs', resourceId: id,
  })
  if (!limit.allowed) return { error: rateLimitError(limit, 'dashboard_pref_write').message }
  // Ensure the prefs row exists before UPDATE; otherwise the UPDATE silently
  // matches 0 rows and we'd lose the write without any signal. Mirrors the
  // pattern in markInboxSeen() in user-prefs.ts.
  await getOrCreatePrefs(userId)
  const supabase = await createClient()
  const { error } = await (supabase as any)
    .from('dashboard_user_prefs')
    .update({ announcement_dismissed_id: id, updated_at: new Date().toISOString() })
    .eq('user_id', userId)
  if (error) return { error: error.message }
  return { ok: true }
}
