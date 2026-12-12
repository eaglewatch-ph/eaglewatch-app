// lib/offline/shell-ready.ts
// The A8.4 "ready offline" hint: a cold-open form is shown as ready only when the session cookie
// (read now) names a user, that user equals `meta.dataOwner`, and the form's shell is in the
// current shell cache. A wrong hint leads to the gate's refusal (ShellOwnerGate), never to another
// account's form. Every failure answers "not ready"; nothing here throws.

import { SHELL_CACHE_NAME } from '@/lib/offline/cold-open-forms'
import { readDataOwner } from '@/lib/offline/data-owner'
import { localSessionUser } from '@/lib/offline/local-session'

/** The cookie's user id when it also equals `meta.dataOwner`; else null. */
export async function agreedShellUser(): Promise<string | null> {
  const session = localSessionUser()
  if (session.kind !== 'user') return null
  const owner = await readDataOwner()
  return owner === session.id ? session.id : null
}

function stillSignedInAs(id: string): boolean {
  const session = localSessionUser()
  return session.kind === 'user' && session.id === id
}

export async function isShellReady(path: string): Promise<boolean> {
  try {
    const user = await agreedShellUser()
    if (!user) return false
    if (typeof caches === 'undefined') return false
    const cache = await caches.open(SHELL_CACHE_NAME)
    const hit = await cache.match(path)
    // Re-read the cookie after the async reads: an account swap during them closes the hint.
    return Boolean(hit) && stillSignedInAs(user)
  } catch {
    return false
  }
}
