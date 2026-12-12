// Per-browser MRU list of guards recently picked in a given picker context
// (e.g. "+ New Movement" vs "+ New Request"), so an admin filing several
// movements for the same handful of guards can one-tap re-pick instead of
// re-typing. localStorage-backed; keyed per context so the two flows don't
// bleed into each other. Best-effort — any storage error is swallowed (private
// mode, quota, SSR).

// Mirrors EmployeeSearchResult so a re-picked recent is a complete selection
// (consumers read detachment_id / position). Kept as its own type to avoid a
// client→'use server' import.
export type RecentGuard = {
  id: string
  full_name: string
  position: string | null
  guard_code: string | null
  status: string | null
  photo_url: string | null
  detachment_id: string | null
  detachment_name: string | null
}

const PREFIX = 'ew:recent-guards:'
export const MAX_RECENT_GUARDS = 6

export function getRecentGuards(key: string): RecentGuard[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = window.localStorage.getItem(PREFIX + key)
    if (!raw) return []
    const arr = JSON.parse(raw)
    return Array.isArray(arr) ? (arr as RecentGuard[]).filter((g) => g && g.id) : []
  } catch {
    return []
  }
}

export function pushRecentGuard(key: string, g: RecentGuard): void {
  if (typeof window === 'undefined' || !g?.id) return
  try {
    const next = [g, ...getRecentGuards(key).filter((x) => x.id !== g.id)].slice(0, MAX_RECENT_GUARDS)
    window.localStorage.setItem(PREFIX + key, JSON.stringify(next))
  } catch {
    /* best-effort */
  }
}
