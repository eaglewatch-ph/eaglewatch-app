// lib/movements/resolve-user-names.ts
//
// Resolve a set of auth user-ids to display names: prefer the linked
// employee's full_name, fall back to the profile's composed name, then its full_name.
// Shared by the movement detail page, the row-diff timeline, and the status
// history strip (all three previously inlined this identical two-step).
// Chunk-safe per the URL-length rule (no 100+ UUIDs in one .in()).

import { selectInChunks } from '@/lib/supabase/chunked-in'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function resolveUserNames(supabase: any, userIds: string[]): Promise<Map<string, string>> {
  const ids = Array.from(new Set(userIds.filter(Boolean)))
  const map = new Map<string, string>()
  if (ids.length === 0) return map
  const empsByUser = await selectInChunks<{ user_id: string | null; full_name: string | null }>(
    ids,
    (chunk) => supabase.from('employees').select('user_id, full_name').in('user_id', chunk),
  )
  for (const e of empsByUser) {
    if (e.user_id && !map.has(e.user_id) && e.full_name) map.set(e.user_id, e.full_name)
  }
  const missing = ids.filter((id) => !map.has(id))
  if (missing.length) {
    const profs = await selectInChunks<{ id: string; first_name: string | null; last_name: string | null; full_name: string | null }>(
      missing,
      (chunk) => supabase.from('profiles').select('id, first_name, last_name, full_name').in('id', chunk),
    )
    for (const p of profs) {
      const name = [p.first_name, p.last_name].filter(Boolean).join(' ').trim() || p.full_name || '(unnamed)'
      map.set(p.id, name)
    }
  }
  return map
}
