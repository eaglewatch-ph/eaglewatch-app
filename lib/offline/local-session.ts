import { authStorageKey, decodeSessionUser, type LocalSession } from '@/lib/offline/session-cookie'

// Who does THIS browser's auth cookie say is signed in, right now? The pure cookie parser
// (and the rules it follows: synchronous, fail closed, never logs) lives in session-cookie.ts
// so a module that only needs the parser can import it without this file; see its header.
// Admission rule A0 (spec Part A): per-user offline data is used only when this read says
// `user` with the id the data was stamped with. `unknown` and `signed-out` close everything.

export type { LocalSession }
export { authStorageKey, combineChunksSync, decodeSessionUser } from '@/lib/offline/session-cookie'

/** Read NOW, synchronously, from `document.cookie`. No document or any failure -> unknown. */
export function localSessionUser(): LocalSession {
  try {
    if (typeof document === 'undefined') return { kind: 'unknown' }
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL
    if (!url) return { kind: 'unknown' }
    return decodeSessionUser(document.cookie, authStorageKey(url))
  } catch {
    return { kind: 'unknown' }
  }
}
