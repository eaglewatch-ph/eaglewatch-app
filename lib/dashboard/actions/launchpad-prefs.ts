// lib/dashboard/actions/launchpad-prefs.ts
//
// Persists the Launchpad's collapse state. Phase 1's
// `setSectionCollapsed` in `lib/dashboard/user-prefs.ts` is strictly typed
// to the per-classification `SectionKey` union; Launchpad isn't one of those
// (it's neither a classification card-grid nor wrapped in
// <DashboardSection>), so we write through this dedicated helper to the
// same `dashboard_user_prefs.section_state` jsonb column.
//
// Section G of V3 Admin Dashboard Phase 2.

'use server'

import { createClient } from '@/lib/supabase/server'
import { getAdminUserId } from '@/lib/dashboard/auth'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'

/**
 * Persists the Launchpad's collapse state to
 * `dashboard_user_prefs.section_state.launchpad`. Merges with any existing
 * keys (e.g. the 7 classification sections Phase 1 writes) so we never
 * clobber sibling entries.
 *
 * Discriminated result per CLAUDE.md §7.
 */
export async function setLaunchpadCollapsed(
  collapsed: boolean,
): Promise<{ ok: true } | { error: string }> {
  const userId = await getAdminUserId()

  // Self-scoped collapse-state write, fired by a click. Capped so a component stuck in a re-render loop cannot hammer it.
  const limit = await gate('dashboard_pref_write', `user:${userId}`, {
    userId: userId, resourceType: 'dashboard_user_prefs',
  })
  if (!limit.allowed) return { error: rateLimitError(limit, 'dashboard_pref_write').message }
  const supabase = await createClient()

  // Read current section_state so the upsert merges instead of clobbering
  // the 7 classification keys (deployment, sa, supervisor, …).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: existing } = await (supabase as any)
    .from('dashboard_user_prefs')
    .select('section_state')
    .eq('user_id', userId)
    .maybeSingle()

  const merged = {
    ...(existing?.section_state ?? {}),
    launchpad: collapsed ? 'collapsed' : 'expanded',
  }

  // Upsert (idempotent — INSERT if absent, UPDATE otherwise).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any)
    .from('dashboard_user_prefs')
    .upsert(
      { user_id: userId, section_state: merged, updated_at: new Date().toISOString() },
      { onConflict: 'user_id' },
    )

  if (error) return { error: 'Failed to save preference.' }
  return { ok: true }
}
