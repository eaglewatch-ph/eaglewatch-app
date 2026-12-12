// Rank prefixes people type in front of guard names (SG, SO, SR, PSO,
// MSG, OIC). They're not part of the stored full_name, so we drop them
// from the token list before building the ILIKE filters.
const RANK_PREFIXES = new Set(['sg', 'so', 'sr', 'pso', 'msg', 'oic'])

// Characters with meaning inside a PostgREST `.or()` filter string
// (`,` separates clauses, `()` group, `*` is the alternate wildcard, `"`
// quotes a value). None can be matched literally through `.or()`, so they are
// treated as separators.
const OR_SPECIALS = /[,()*"]/g

/**
 * Split a user-typed search string into RAW normalized tokens: PostgREST
 * `.or()` specials stripped, rank prefixes dropped, nothing escaped.
 *
 * Use this when the token is compared as text (ranking, exact-code checks,
 * `cs.{…}` array members). Escape per use: `escapeIlike` for an ILIKE branch;
 * nothing else wants escaped text.
 *
 * Names are stored as "Last, First M.", so a single ILIKE against the
 * raw query misses the common first-then-last order ("Zufono Digu" →
 * substring not present in "Digu, Zufono C." because of the comma).
 * Tokenizing on whitespace lets each token be matched independently;
 * callers AND the tokens together to enforce all-must-match semantics.
 */
export function tokenizeEmployeeSearchRaw(q: string): string[] {
  return q
    .replace(OR_SPECIALS, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !RANK_PREFIXES.has(t.toLowerCase()))
}

/** Escape a raw token for a Postgres ILIKE pattern: `\`, `%` and `_` match literally. */
export function escapeIlike(t: string): string {
  return t.replace(/[\\%_]/g, (m) => `\\${m}`)
}

/**
 * Legacy shape used by the many other employee/guard searches: raw tokens with
 * ILIKE wildcards (`%`, `_`) already escaped so a literal `%` someone types is
 * matched literally instead of behaving as a wildcard. New code that needs the
 * token as text should call `tokenizeEmployeeSearchRaw` instead.
 */
export function tokenizeEmployeeSearch(q: string): string[] {
  return tokenizeEmployeeSearchRaw(q).map((t) => t.replace(/[%_]/g, (m) => `\\${m}`))
}
