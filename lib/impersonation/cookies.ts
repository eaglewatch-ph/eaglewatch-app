import { createChunks, isChunkLike } from '@supabase/ssr'

// Set only while an admin views as someone else (impersonation-actions.ts).
// A plain module: a 'use server' file may export async functions only.
//
// The cookie holds a JSON backup of the admin's own auth cookies, and those are
// already chunked by @supabase/ssr (~4.4 KB). One cookie that size is over the
// browser's 4,096-byte limit and is silently dropped, so the backup is chunked
// the same way: `eaglewatch_imp_backup` when it fits, else `.0`, `.1`, ….
export const IMPERSONATION_BACKUP_COOKIE = 'eaglewatch_imp_backup'

type NamedCookie = { name: string; value: string }

/** The cookies to set for a backup `value` (one, or several numbered chunks). */
export function backupCookieChunks(value: string): NamedCookie[] {
  return createChunks(IMPERSONATION_BACKUP_COOKIE, value)
}

/** Every cookie name that belongs to the backup: the base name or `.<n>`. */
export function backupCookieNames(all: NamedCookie[]): string[] {
  return all.map((c) => c.name).filter((n) => isChunkLike(n, IMPERSONATION_BACKUP_COOKIE))
}

/** The backup value, or null if there is none. Prefers the single cookie (also
 *  what older sessions have), else joins `.0`, `.1`, … and stops at the first
 *  gap — a missing chunk then yields unparseable JSON, which callers treat as
 *  a bad backup. */
export function readBackupCookie(all: NamedCookie[]): string | null {
  const byName = new Map(all.map((c) => [c.name, c.value]))
  const single = byName.get(IMPERSONATION_BACKUP_COOKIE)
  if (single !== undefined) return single
  let joined = ''
  for (let i = 0; byName.has(`${IMPERSONATION_BACKUP_COOKIE}.${i}`); i++) {
    joined += byName.get(`${IMPERSONATION_BACKUP_COOKIE}.${i}`)
  }
  return joined || null
}
