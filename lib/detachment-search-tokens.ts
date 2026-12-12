// lib/detachment-search-tokens.ts
//
// Split a user-typed detachment search string into ILIKE-ready tokens for
// queries against detachments.name / detachments.city and clients.name.
//
// Each token is lowercased, whitespace-trimmed, with ILIKE wildcards
// escaped so a literal % typed by the user matches literally. Comma and
// parens are stripped because they have meaning in PostgREST .or() syntax.
//
// Callers AND the tokens together so multi-word queries narrow the result
// set ("ayala makati" → name~%ayala% AND (name~%makati% OR city~%makati%)).
export function tokenizeDetachmentSearch(q: string): string[] {
  return q
    .replace(/[,()]/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0)
    .map((t) => t.replace(/[%_]/g, (m) => `\\${m}`))
}
