// Per-browser MRU list of detachments recently picked in a given picker context
// (e.g. "New Movement" vs "Transfer" vs "Assignment"), so an admin filing several
// movements to the same handful of detachments can one-tap re-pick instead of
// re-typing. localStorage-backed; keyed per context so different flows don't
// bleed into each other. Best-effort — any storage error is swallowed (private
// mode, quota, SSR).

// Mirrors DetachmentSearchResult's key fields. Kept as its own type to avoid a
// client→'use server' import.
export type RecentDetachment = {
  id: string
  name: string
  status?: string | null
}

const PREFIX = 'ew:recent-detachments:'
const MAX = 6

export function getRecentDetachments(key: string): RecentDetachment[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = window.localStorage.getItem(PREFIX + key)
    if (!raw) return []
    const arr = JSON.parse(raw)
    return Array.isArray(arr) ? (arr as RecentDetachment[]).filter((d) => d && d.id) : []
  } catch {
    return []
  }
}

export function pushRecentDetachment(key: string, d: RecentDetachment): void {
  if (typeof window === 'undefined' || !d?.id) return
  try {
    const next = [d, ...getRecentDetachments(key).filter((x) => x.id !== d.id)].slice(0, MAX)
    window.localStorage.setItem(PREFIX + key, JSON.stringify(next))
  } catch {
    /* best-effort */
  }
}
