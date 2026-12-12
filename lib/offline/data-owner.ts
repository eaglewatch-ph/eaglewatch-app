// lib/offline/data-owner.ts
// `meta.dataOwner`: which user the per-user data on this phone was last tidied for.
// Hygiene and a hint only (spec A6): admission never reads it (A0 is the cookie read now).
// `OfflineDataOwner` compares it with the cookie's user to decide when to clear.

import { idbGet, idbPut } from '@/lib/offline/idb'
import { localSessionUser } from '@/lib/offline/local-session'

export const DATA_OWNER_META_KEY = 'dataOwner'

export async function readDataOwner(): Promise<string | null> {
  try {
    const row = await idbGet<{ key: string; value: unknown }>('meta', DATA_OWNER_META_KEY)
    return typeof row?.value === 'string' ? row.value : null
  } catch {
    return null
  }
}

/** False when the stamp could not be written (IndexedDB blocked or full). Never throws. */
export async function writeDataOwner(id: string): Promise<boolean> {
  try {
    return await idbPut('meta', { key: DATA_OWNER_META_KEY, value: id })
  } catch {
    return false
  }
}

// ── Settling (first-run race) ───────────────────────────────────────────────────────────────
// On a phone's first run of this code there is no `dataOwner`, so `OfflineDataOwner` clears the
// per-user data and then stamps. A seeder that writes the identity/roster meanwhile would have
// that first write wiped by the clear. Seeders await `whenDataOwnerSettled()` first.
// Per page load, in memory: nothing here is persisted or admits anything.

/** Longest a seeder waits for the tidy, so a stuck IndexedDB never blocks seeding. */
export const DATA_OWNER_SETTLE_CAP_MS = 1_000

const waiters = new Map<string, Set<() => void>>()

/** `OfflineDataOwner` calls this when its tidy for `id` is over (cleared + stamped, or given up). */
export function markDataOwnerSettled(id: string): void {
  const set = waiters.get(id)
  if (!set) return
  waiters.delete(id)
  for (const release of Array.from(set)) release()
}

/**
 * Resolves once the cookie's user has been tidied for: at once when nothing is signed in (or the
 * stamp already names them), else when the tidy reports done, capped at DATA_OWNER_SETTLE_CAP_MS.
 * Never rejects. Call from an effect or handler (it starts a timer).
 */
export async function whenDataOwnerSettled(): Promise<void> {
  const session = localSessionUser()
  if (session.kind !== 'user') return
  const id = session.id
  if ((await readDataOwner()) === id) return
  await new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const release = () => {
      if (timer !== null) clearTimeout(timer)
      waiters.get(id)?.delete(release)
      resolve()
    }
    let set = waiters.get(id)
    if (!set) waiters.set(id, (set = new Set()))
    set.add(release)
    timer = setTimeout(release, DATA_OWNER_SETTLE_CAP_MS)
  })
}
