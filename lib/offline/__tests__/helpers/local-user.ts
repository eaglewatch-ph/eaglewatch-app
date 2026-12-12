// Test helper: who does "the session cookie, read now" say is signed in?
// Usage in a test file (the factory must live in the file so vitest hoists it):
//   vi.mock('@/lib/offline/local-session', async () => (await import('./helpers/local-user')).localSessionModule())
//   beforeEach(() => mockLocalUser('u1'))
import { vi } from 'vitest'
import type { LocalSession } from '@/lib/offline/local-session'

let current: LocalSession = { kind: 'signed-out' }

/** Set what `localSessionUser()` returns: a user id, or an explicit session kind. */
export function mockLocalUser(who: string | LocalSession): void {
  current = typeof who === 'string' ? { kind: 'user', id: who } : who
}

/** Factory for `vi.mock('@/lib/offline/local-session', …)`: the real module with a controllable read. */
export async function localSessionModule(): Promise<typeof import('@/lib/offline/local-session')> {
  const actual = await vi.importActual<typeof import('@/lib/offline/local-session')>('@/lib/offline/local-session')
  return { ...actual, localSessionUser: () => current }
}
