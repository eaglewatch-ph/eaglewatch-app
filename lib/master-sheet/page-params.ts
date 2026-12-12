// The Master Sheet Check page's URL state (?tab, ?q, ?page, ?per_page, and the Differences / Paired filters) and the one pure helper that cuts a list to one page.
// Pure, no I/O: the server page parses the URL with parseMsParams and slices the ACTIVE tab's list with pageSlice, so a page loads only its own rows' headcount.

export const MS_TABS = ['pair', 'auto', 'differences', 'paired', 'import'] as const
export type MsTab = (typeof MS_TABS)[number]
export type MsListTab = Exclude<MsTab, 'import'>
export const MS_PAGE_SIZES = [10, 25, 50, 100] as const
export const MS_DEFAULT_PER_PAGE = 25
export const MS_SHOW_FILTERS = ['all', 'needs-site', 'skipped', 'differs'] as const
export type MsShow = (typeof MS_SHOW_FILTERS)[number]

export type MsParams = { tab: MsTab; q: string; page: number; perPage: number; kind: 'all' | 'spec' | 'status'; field: string; show: MsShow }

const first = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v)

/**
 * Reads the page's URL. A tab that is missing or unknown becomes the first of To pair / Check auto-pairs / Differences with rows, else Paired & skipped;
 * a page size that is not one of MS_PAGE_SIZES becomes 25; a page that is not a whole number >= 1 becomes 1 (pageSlice then clamps one past the end).
 */
export function parseMsParams(sp: Record<string, string | string[] | undefined>, counts: Record<MsListTab, number>): MsParams {
  const tabRaw = first(sp.tab)
  const tab = (MS_TABS as readonly string[]).includes(tabRaw ?? '')
    ? (tabRaw as MsTab)
    : (['pair', 'auto', 'differences'] as const).find((t) => counts[t] > 0) ?? 'paired'
  const perRaw = Number(first(sp.per_page))
  const pageRaw = Number(first(sp.page))
  const kindRaw = first(sp.kind)
  const showRaw = first(sp.show)
  return {
    tab,
    q: (first(sp.q) ?? '').trim().slice(0, 100),
    page: Number.isInteger(pageRaw) && pageRaw >= 1 ? pageRaw : 1,
    perPage: (MS_PAGE_SIZES as readonly number[]).includes(perRaw) ? perRaw : MS_DEFAULT_PER_PAGE,
    kind: kindRaw === 'spec' || kindRaw === 'status' ? kindRaw : 'all',
    field: first(sp.field) || 'all',
    show: (MS_SHOW_FILTERS as readonly string[]).includes(showRaw ?? '') ? (showRaw as MsShow) : 'all',
  }
}

// Case-folded and diacritic-free ("Parañaque" = "paranaque"); a search is a plain substring of this, never a pattern.
const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()

/** The `q` matches (substring, case and diacritics ignored) over `text(item)`, then one page of what matched; a page past the end is clamped to the last. */
export function pageSlice<T>(
  items: readonly T[],
  p: { q: string; page: number; perPage: number },
  text: (t: T) => string,
): { items: T[]; total: number; page: number; lastPage: number } {
  const needle = fold(p.q.trim())
  const matched = needle ? items.filter((t) => fold(text(t)).includes(needle)) : [...items]
  const total = matched.length
  const lastPage = Math.max(1, Math.ceil(total / p.perPage))
  const page = Math.min(Math.max(1, p.page), lastPage)
  return { items: matched.slice((page - 1) * p.perPage, page * p.perPage), total, page, lastPage }
}
