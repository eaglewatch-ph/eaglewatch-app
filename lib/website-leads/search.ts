// lib/website-leads/search.ts
//
// Server-side search for the Website Leads queue (/dashboard/admin/website-leads).
//
// The search box has rendered since the page shipped — `configs.tsx`'s
// LEADS_FILTER_CONFIG sets a placeholder, and WebsiteLeadsClient pushes `?q=` —
// but `page.tsx` never read the param, so typing filtered nothing. This module
// is the missing query half. Same failure shape as the `?sort=` no-op fixed in
// PR #821: the control shipped, the query never did.
//
// Why NOT reuse `lib/employee-search-tokens.ts`: that tokenizer strips guard
// rank prefixes (sg/so/sr/pso/msg/oic) before matching. Correct for guard names,
// wrong here — those letter pairs are ordinary words in company names ("SO Foods
// Corp", "SR Trading"), and dropping the token would silently WIDEN the match to
// every lead rather than narrowing it. Everything else (comma/paren stripping,
// `%`/`_` escaping, AND-across-tokens) follows the same precedent, so the two
// read alike where they behave alike.
//
// Semantics: tokens AND together, fields OR within a token. "acme makati"
// requires both words, each matching any one searchable field. Each token
// becomes one `.or()` call and repeated `.or()` calls AND in PostgREST.

// Identity fields first, then the one free-text field per tab. The free-text
// column (site details / experience) is where location and role context lives —
// "makati", "mall", "BPO" only ever appear there — so leaving it out made the
// most natural searches miss. It does widen matches for generic words, which is
// the accepted trade: a search that over-matches is recoverable, one that
// silently misses is not.
export const INQUIRY_SEARCH_COLUMNS = [
  'company', 'contact_person', 'email', 'phone', 'site_details',
] as const

export const APPLICATION_SEARCH_COLUMNS = [
  'full_name', 'mobile', 'position', 'license_no', 'experience',
] as const

// Each token adds one `.or()` group of N ilike clauses to the query string, so
// an unbounded paste ("please find the lead from the client we met last week…")
// would push the URL toward the truncation limit that bites `.in()` filters
// elsewhere (see CLAUDE.md hard rule). Six tokens is far past any real search.
const MAX_TOKENS = 6

/**
 * Split a user-typed lead search into ILIKE-ready tokens.
 *
 * `,` `(` `)` are separators in PostgREST `.or()` syntax and `\` is its escape
 * character — a literal one in the needle would consume the character after it
 * and corrupt the filter — so all four are replaced with whitespace rather than
 * escaped. `%` and `_` ARE escaped, so someone searching for a literal "50%"
 * matches that text instead of turning the token into a wildcard.
 */
export function tokenizeLeadSearch(q: string | null | undefined): string[] {
  if (!q) return []
  return q
    .replace(/[,()\\]/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .map((t) => t.replace(/[%_]/g, (m) => `\\${m}`))
    .slice(0, MAX_TOKENS)
}

/** The `.or()` expression for one token: that token against every column. */
export function leadSearchOrExpr(token: string, columns: readonly string[]): string {
  return columns.map((c) => `${c}.ilike.%${token}%`).join(',')
}

/**
 * Chain one `.or()` per token onto a PostgREST query builder. Returns the
 * chained builder; an empty token list returns it untouched, so callers can
 * apply this unconditionally. A search matching nothing simply yields 0 rows —
 * and because the same filter rides on the `count: 'exact'` query, the section
 * headers stay consistent with what's listed.
 */
export function applyLeadSearch<T>(query: T, tokens: string[], columns: readonly string[]): T {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let q: any = query
  for (const t of tokens) q = q.or(leadSearchOrExpr(t, columns))
  return q as T
}
