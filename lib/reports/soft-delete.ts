// lib/reports/soft-delete.ts
// Pure helpers shared by the UIR + Critical Incident deletion actions. No
// Supabase/React imports so they're trivially unit-testable.

/** Max ids per .in() write chunk — stays well under the URL-length trap. */
export const PURGE_CHUNK = 50

/** The column patch that soft-deletes a row. */
export function softDeletePatch(actorId: string, now: string): { deleted_at: string; deleted_by: string } {
  return { deleted_at: now, deleted_by: actorId }
}

/** The column patch that restores a soft-deleted row. */
export function restorePatch(): { deleted_at: null; deleted_by: null } {
  return { deleted_at: null, deleted_by: null }
}

/** Split an array into fixed-size chunks. */
export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}
