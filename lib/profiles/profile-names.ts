// lib/profiles/profile-names.ts
//
// Resolve auth-user ids to a name to show (`profileName`: full_name, else first + last). Replaces the `profiles!<col>(full_name)` embed on tables whose
// user columns reference auth.users and NOT public.profiles (guard_request_comments.author_id,
// non_conforming_tags.tagged_by / resolved_by): PostgREST finds no relationship for such an embed (PGRST200), so the
// whole select failed. profiles.id IS the auth user id (001_foundation.sql), so a by-id lookup is the same join.
//
// Names are decorative: a failed read is logged and yields an empty map (callers render "unknown") instead of
// throwing the page down. Chunked per the URL-length rule (never 100+ ids in one .in()).

import { selectAllInChunks } from '@/lib/supabase/chunked-in'

type NameColumns = { full_name?: string | null; first_name?: string | null; last_name?: string | null }

/** The name to show for a profile row: full_name, else first + last (profile set-up saves only the parts), else null. */
export function profileName(p: NameColumns | null | undefined): string | null {
  return p?.full_name?.trim() || [p?.first_name, p?.last_name].map((v) => v?.trim()).filter(Boolean).join(' ') || null
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function loadProfileNames(supabase: any, userIds: (string | null | undefined)[]): Promise<Map<string, string | null>> {
  const names = new Map<string, string | null>()
  const ids = [...new Set(userIds.filter((v): v is string => !!v))]
  if (ids.length === 0) return names
  try {
    const rows = await selectAllInChunks<{ id: string } & NameColumns>(ids, (chunk) =>
      supabase.from('profiles').select('id, full_name, first_name, last_name').in('id', chunk),
    )
    for (const r of rows) names.set(r.id, profileName(r))
  } catch (e) {
    console.error('[profile-names] profiles read failed', e)
  }
  return names
}
