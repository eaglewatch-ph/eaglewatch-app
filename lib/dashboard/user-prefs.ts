'use server'
// lib/dashboard/user-prefs.ts
// Server actions for per-user dashboard preferences (section collapse state,
// inbox seen marker, dismissed announcement, pinned/hidden cards).

import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getAdminUserId } from './auth'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import type { DashboardPrefs, SectionKey } from './types'

const DEFAULT_PREFS: Omit<DashboardPrefs, 'user_id' | 'updated_at'> = {
  section_state: {},
  inbox_last_seen_at: null,
  inbox_priority_filter: 'all',
  announcement_dismissed_id: null,
  pinned_cards: [],
  hidden_cards: [],
}

export async function getOrCreatePrefs(userId?: string): Promise<DashboardPrefs> {
  // Always gate. When the caller passes userId (server component shortcut),
  // we still need to confirm the request comes from an admin context — otherwise
  // a future non-admin caller could read any user's prefs.
  await requireAdmin()
  const resolvedUserId = userId ?? (await getAdminUserId())
  const supabase = await createClient()

  const { data: existing } = await (supabase as any)
    .from('dashboard_user_prefs')
    .select('*')
    .eq('user_id', resolvedUserId)
    .maybeSingle()

  if (existing) return existing as DashboardPrefs

  // First-load: insert defaults, ON CONFLICT DO NOTHING (race-safe).
  const newRow = { user_id: resolvedUserId, ...DEFAULT_PREFS }
  const { error } = await (supabase as any)
    .from('dashboard_user_prefs')
    .upsert(newRow, { onConflict: 'user_id' })

  if (error) {
    throw new Error(`Failed to create dashboard prefs: ${error.message}`)
  }

  return { ...newRow, updated_at: new Date().toISOString() } as DashboardPrefs
}

export async function setSectionCollapsed(
  section: SectionKey,
  collapsed: boolean,
): Promise<{ ok: true } | { error: string }> {
  const userId = await getAdminUserId()
  // Self-scoped preference write driven by a click. getOrCreatePrefs is
  // deliberately NOT gated: it is the render-path read-or-create for the row
  // itself, so a cap there would fail a PAGE LOAD rather than a runaway write.
  const limit = await gate('dashboard_pref_write', `user:${userId}`, {
    userId, resourceType: 'dashboard_user_prefs',
  })
  if (!limit.allowed) return { error: rateLimitError(limit, 'dashboard_pref_write').message }

  const supabase = await createClient()
  const prefs = await getOrCreatePrefs(userId)

  const next = {
    ...prefs.section_state,
    [section]: (collapsed ? 'collapsed' : 'expanded') as 'collapsed' | 'expanded',
  }

  const { error } = await (supabase as any)
    .from('dashboard_user_prefs')
    .update({ section_state: next, updated_at: new Date().toISOString() })
    .eq('user_id', userId)

  if (error) return { error: error.message }
  return { ok: true }
}

type InboxPriorityFilter = 'all' | 'critical' | 'high' | 'medium' | 'low'

export async function setInboxPriorityFilter(
  filter: InboxPriorityFilter,
): Promise<{ ok: true } | { error: string }> {
  const userId = await getAdminUserId()
  // Self-scoped preference write driven by a click. getOrCreatePrefs is
  // deliberately NOT gated: it is the render-path read-or-create for the row
  // itself, so a cap there would fail a PAGE LOAD rather than a runaway write.
  const limit = await gate('dashboard_pref_write', `user:${userId}`, {
    userId, resourceType: 'dashboard_user_prefs',
  })
  if (!limit.allowed) return { error: rateLimitError(limit, 'dashboard_pref_write').message }

  await getOrCreatePrefs(userId)
  const supabase = await createClient()
  const { error } = await (supabase as any)
    .from('dashboard_user_prefs')
    .update({
      inbox_priority_filter: filter,
      updated_at: new Date().toISOString(),
    })
    .eq('user_id', userId)
  if (error) return { error: error.message }
  return { ok: true }
}

export async function markInboxSeen(): Promise<{ ok: true } | { error: string }> {
  const userId = await getAdminUserId()
  // Self-scoped preference write driven by a click. getOrCreatePrefs is
  // deliberately NOT gated: it is the render-path read-or-create for the row
  // itself, so a cap there would fail a PAGE LOAD rather than a runaway write.
  const limit = await gate('dashboard_pref_write', `user:${userId}`, {
    userId, resourceType: 'dashboard_user_prefs',
  })
  if (!limit.allowed) return { error: rateLimitError(limit, 'dashboard_pref_write').message }

  // Ensure the prefs row exists before UPDATE; otherwise the UPDATE silently
  // matches 0 rows and we'd lose the write without any signal.
  await getOrCreatePrefs(userId)
  const supabase = await createClient()

  const { error } = await (supabase as any)
    .from('dashboard_user_prefs')
    .update({
      inbox_last_seen_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('user_id', userId)

  if (error) return { error: error.message }
  return { ok: true }
}
