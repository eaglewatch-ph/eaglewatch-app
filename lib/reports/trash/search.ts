// Pure search + pagination helpers for the Trash page. No Supabase / React
// imports so they're trivially unit-testable and safe to import anywhere.

export const PAGE_SIZE = 50

/**
 * Normalise a raw search term for safe use inside a PostgREST `.or()` filter
 * string. Strips the grammar-reserved characters (`, ( )`) and ilike wildcards
 * (`% _ *`) plus backslash — any of which would corrupt the filter — then
 * collapses whitespace and caps length.
 */
export function sanitizeSearch(raw: string | null | undefined): string {
  if (!raw) return ''
  return raw
    .replace(/[,()%_*\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100)
}

/** Parse a `?page=` param; defaults to 1 for junk / non-positive input. */
export function clampPage(raw: string | null | undefined): number {
  const n = parseInt(raw ?? '1', 10)
  return Number.isFinite(n) && n > 0 ? n : 1
}

/** Zero-based row offset for a 1-based page number. */
export function pageOffset(page: number): number {
  return (Math.max(1, page) - 1) * PAGE_SIZE
}

/** Total page count for a filtered row total (never below 1). */
export function totalPages(total: number): number {
  return Math.max(1, Math.ceil(total / PAGE_SIZE))
}

/**
 * Assemble the `.or()` parts for a Trash search: one `ilike` per text column,
 * plus one `in.()` per FK whose related-name lookup resolved to ids. Pure — the
 * caller resolves the ids (bounded) and passes them in.
 */
export function buildOrParts(
  textCols: string[],
  q: string,
  resolved: Array<{ fkCol: string; ids: string[] }>,
): string[] {
  const parts = textCols.map((c) => `${c}.ilike.%${q}%`)
  for (const r of resolved) {
    if (r.ids.length > 0) parts.push(`${r.fkCol}.in.(${r.ids.join(',')})`)
  }
  return parts
}
