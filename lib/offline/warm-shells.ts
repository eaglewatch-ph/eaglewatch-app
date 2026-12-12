// lib/offline/warm-shells.ts
//
// OD8: after sign-in, fetch the signed-in user's OWN cold-open form shells and store them in the
// shell cache, so a first offline open works without "open each form once with signal". The SW
// serves what this puts there (spike S5: a window-side `cache.put` is served by NetworkFirst).
//
// Safety (admission rule A0): the cookie is read NOW at every step. A document is stored only if
// the server answered 200, was not redirected, is HTML, and carries the gate marker for the user
// the cookie names AFTER the fetch (a streamed `redirect()` arrives as a 200 without the marker; a
// document baked for another account names the wrong user). Never throws.

import { SHELL_CACHE_NAME, visibleColdOpenForms, COLD_OPEN_FORMS, type ColdOpenForm } from '@/lib/offline/cold-open-forms'
import { whenDataOwnerSettled } from '@/lib/offline/data-owner'
import { idbGet, idbPut } from '@/lib/offline/idb'
import { getAdmittedIdentity } from '@/lib/offline/identity'
import { localSessionUser } from '@/lib/offline/local-session'
import { isSignedOutLatched } from '@/lib/offline/notices'
import { registerOfflineResource } from '@/lib/offline/ordered-seed'
import { isOnline } from '@/lib/offline/use-online-status'

/** Throttle stamp for a full refresh; cleared with the other per-user meta (sign-out / switch). */
export const SHELLS_WARMED_META_KEY = 'shellsWarmedAt'
registerOfflineResource(SHELLS_WARMED_META_KEY)

/** The SW's ExpirationPlugin does not track window-written entries, so cap here. */
export const WARM_CACHE_FULL = 64
/**
 * One run's most urls: every non-parameterized form (9 today; an admin sees all) plus two parameterized forms for up to
 * MAX_DET_URLS detachments each. Kept under WARM_CACHE_FULL so a full plan never pushes the cache past it; the order in
 * planWarm makes a cap that does bite drop the LAST detachments of every form, never a whole form.
 */
export const WARM_MAX_URLS = 50
export const WARM_CONCURRENCY = 2
export const WARM_REFRESH_MS = 24 * 60 * 60 * 1000
const MAX_DET_URLS = 20

type Connection = { saveData?: boolean; effectiveType?: string; type?: string }
export type WarmPolicy = 'skip' | 'missing-only' | 'refresh'

export function connectionPolicy(c: Connection | undefined): WarmPolicy {
  if (c?.saveData === true || c?.effectiveType === 'slow-2g' || c?.effectiveType === '2g') return 'skip'
  if (c?.type === 'cellular') return 'missing-only'
  return 'refresh'
}

/** `pathname + search` of a cached request url, so absolute cache keys compare with planned urls. */
function relative(raw: string): string {
  try {
    const u = new URL(raw, 'http://x')
    return u.pathname + u.search
  } catch {
    return raw
  }
}

export function planWarm(input: {
  forms: ColdOpenForm[]
  roles: string[]
  assignedDetachments: { id: string; name: string }[] | null
  cachedUrls: string[]
  policy: WarmPolicy
  lastWarmedAt: number
  now: number
}): string[] {
  if (input.policy === 'skip') return []
  const visible = visibleColdOpenForms(input.forms, input.roles)
  // Plain forms first, then the per-detachment forms round-robin by detachment (det1: A, B; det2: A, B; ...), so a supervisor
  // with many detachments loses the tail detachments of every form when the cap bites, never a whole form (issue #2242).
  const urls: string[] = visible.filter((f) => !f.parameterized).map((f) => f.path)
  const parameterized = visible.filter((f) => f.parameterized)
  for (const det of (input.assignedDetachments ?? []).slice(0, MAX_DET_URLS)) {
    for (const form of parameterized) urls.push(`${form.path}?det=${encodeURIComponent(det.id)}`)
  }
  const cached = new Set(input.cachedUrls.map(relative))
  const refreshDue = input.policy === 'refresh' && input.now - input.lastWarmedAt >= WARM_REFRESH_MS
  const wanted = refreshDue ? urls : urls.filter((u) => !cached.has(u))
  return wanted.slice(0, WARM_MAX_URLS)
}

/**
 * Release a response this run will not keep. A streamed document whose body is never read stays "in flight" (the browser holds
 * the connection until the body is consumed or collected), so a page that ran the warmer never went network-idle when a form
 * fetch had been redirected (the HARD training gate): CI run 42994796075, training-gate.spec.ts.
 */
function dropBody(res: Response): void {
  try {
    void res.body?.cancel().catch(() => undefined)
  } catch {
    /* a locked or already-used body: nothing to release */
  }
}

export async function warmColdOpenShells(): Promise<{ stored: number; skipped: string }> {
  try {
    return await warm()
  } catch {
    return { stored: 0, skipped: 'error' }
  }
}

async function warm(): Promise<{ stored: number; skipped: string }> {
  if (!isOnline()) return { stored: 0, skipped: 'offline' }
  // First run: let the account-change tidy clear and stamp first, or its clear could wipe what we store.
  await whenDataOwnerSettled()
  if (!isOnline()) return { stored: 0, skipped: 'offline' }
  const session = localSessionUser()
  if (session.kind !== 'user') return { stored: 0, skipped: 'no-user' }
  if (isSignedOutLatched(session)) return { stored: 0, skipped: 'latched' }
  const identity = await getAdmittedIdentity()
  if (!identity || identity.userId !== session.id) return { stored: 0, skipped: 'no-identity' }
  const userId = session.id
  const stillValid = (): boolean => {
    const now = localSessionUser()
    return isOnline() && now.kind === 'user' && now.id === userId && !isSignedOutLatched(now)
  }

  const connection = (navigator as Navigator & { connection?: Connection }).connection
  const policy = connectionPolicy(connection)
  if (policy === 'skip') return { stored: 0, skipped: 'connection' }
  let cache: Cache
  let cachedUrls: string[]
  try {
    // Blocked site data (or no Cache API) throws here: nothing to warm into.
    cache = await caches.open(SHELL_CACHE_NAME)
    cachedUrls = (await cache.keys()).map((r) => r.url)
  } catch {
    return { stored: 0, skipped: 'no-cache-api' }
  }
  if (cachedUrls.length >= WARM_CACHE_FULL) return { stored: 0, skipped: 'cache-full' }

  const stamp = await idbGet<{ key: string; value: number }>('meta', SHELLS_WARMED_META_KEY)
  const now = Date.now()
  const plan = planWarm({
    forms: COLD_OPEN_FORMS,
    roles: identity.roles,
    assignedDetachments: identity.assignedDetachments,
    cachedUrls,
    policy,
    lastWarmedAt: stamp?.value ?? 0,
    now,
  })
  if (plan.length === 0) return { stored: 0, skipped: 'nothing-to-do' }

  let stored = 0
  let discarded = false
  let failed = false
  const queue = [...plan]
  const worker = async (): Promise<void> => {
    for (let url = queue.shift(); url !== undefined && !discarded; url = queue.shift()) {
      try {
        const absolute = new URL(url, window.location.origin).href
        const res = await fetch(absolute, { credentials: 'same-origin' })
        // Re-read the cookie after the fetch: an account switch while it was in flight discards it.
        if (!stillValid()) {
          dropBody(res)
          discarded = true
          return
        }
        if (res.status !== 200 || res.redirected || !(res.headers.get('content-type') ?? '').startsWith('text/html')) {
          dropBody(res)
          continue
        }
        const body = await res.clone().text()
        if (!stillValid()) {
          dropBody(res)
          discarded = true
          return
        }
        if (!body.includes(`data-shell-owner="${userId}"`)) {
          dropBody(res)
          continue
        }
        await cache.put(new Request(absolute), res)
        stored += 1
      } catch {
        failed = true // network failure or QuotaExceededError: the others are still attempted
      }
    }
  }
  await Promise.all(Array.from({ length: WARM_CONCURRENCY }, worker))

  if (discarded) return { stored, skipped: 'changed' }
  if (policy === 'refresh' && !failed) await idbPut('meta', { key: SHELLS_WARMED_META_KEY, value: now })
  return { stored, skipped: '' }
}
