// The pages a person pins as sidebar favourites (user_preferences.pinned_pages).
// Any palette page is pinnable: ADMIN_PAGES is every sidebar link + palette-only
// jump + footer link, de-duplicated, and the non-admin palette list is a subset.
// What a person SEES is narrowed later by their own palette.pages.
import { ADMIN_PAGES } from '@/lib/cmdk/pages'

export const MAX_PINNED_PAGES = 12

export const PINNABLE_HREFS: ReadonlySet<string> = new Set(ADMIN_PAGES.map((p) => p.href))

/** Pages that moved: a pin saved under the old href carries over to the new one instead of being dropped. */
export const MOVED_PINNED_HREFS: Readonly<Record<string, string>> = {
  '/dashboard/admin/clients/idof?waiting=1': '/dashboard/admin/clients/idof/waiting-on-accounting',
  '/dashboard/admin/clients/detachments/shift-changes': '/dashboard/admin/clients/idof/shift-changes',
}

/** Known hrefs only (a moved page's old href maps to its new one first), deduped, the person's order kept, first 12; [] for a non-array. */
export function sanitizePinnedPages(v: unknown): string[] {
  if (!Array.isArray(v)) return []
  const out: string[] = []
  for (const raw of v) {
    const x = typeof raw === 'string' ? (MOVED_PINNED_HREFS[raw] ?? raw) : raw
    if (typeof x !== 'string' || !PINNABLE_HREFS.has(x) || out.includes(x)) continue
    out.push(x)
    if (out.length === MAX_PINNED_PAGES) break
  }
  return out
}
