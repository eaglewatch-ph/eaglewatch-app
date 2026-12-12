// lib/website-leads/client-match.ts
// Pure helpers for find-or-create client matching when converting a won
// website inquiry into a real client + detachment. No DB access — the caller
// passes the candidate client list (already loaded by the page). We only ever
// return an EXACT normalized match; a partial/fuzzy near-miss returns null so
// the flow creates a fresh client rather than silently mis-merging (spec §5.1).

/** Normalize a company/client name for fuzzy equality: strip accents, lowercase,
 *  punctuation → space, drop only unambiguous legal-entity suffixes (whole words),
 *  collapse whitespace. "Globe Telecom, Inc." and "globe telecom" normalize equal.
 *  We deliberately do NOT strip descriptor words like "Services", "Enterprises",
 *  "Holdings", "Group", or "International" — in PH security-industry names these
 *  are frequently load-bearing (e.g. "Allied Security Services" vs "Allied
 *  Security" may be different clients), and a false-merge is worse than a missed
 *  match (the admin still confirms/overrides the client in the conversion banner). */
export function normalizeClientName(raw: string | null | undefined): string {
  if (!raw) return ''
  let s = raw.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  s = s.replace(/[^a-z0-9]+/g, ' ')
  s = s.replace(
    /\b(inc|incorporated|corp|corporation|co|company|ltd|limited|llc)\b/g,
    ' ',
  )
  return s.replace(/\s+/g, ' ').trim()
}

export type ClientLike = { id: string; name: string }

/** Find the exact normalized client match for a company name, or null. */
export function matchClientByName<T extends ClientLike>(
  clients: readonly T[],
  company: string | null | undefined,
): T | null {
  const target = normalizeClientName(company)
  if (!target) return null
  for (const c of clients) if (normalizeClientName(c.name) === target) return c
  return null
}
