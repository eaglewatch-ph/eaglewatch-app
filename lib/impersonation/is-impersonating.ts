import 'server-only'
import { cookies } from 'next/headers'
import { IMPERSONATION_BACKUP_COOKIE } from './cookies'

/** True whenever the impersonation backup cookie is present, whole or chunked
 *  (see cookies.ts) — the base name or its first chunk `.0`. A cookie read
 *  cannot fail open — unlike getActiveImpersonation(), which ignores its query
 *  error and returns null. A stale or forged cookie only blocks the holder's
 *  own preference saves. */
export async function isImpersonatingStrict(): Promise<boolean> {
  const store = await cookies()
  return store.has(IMPERSONATION_BACKUP_COOKIE) || store.has(`${IMPERSONATION_BACKUP_COOKIE}.0`)
}
