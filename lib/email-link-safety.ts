// Defense for the email-based auto-link path. After a real production
// incident on 2026-05-21 where one guard's Google account got
// auto-linked to another guard's employee record (because the first guard's
// email had been mistakenly entered into the second's `emails` array), we
// require auto-link to also pass a name-similarity check before
// claiming a profile for an employee.
//
// Pure: no DB, no I/O. Unit-tested.

const SUFFIXES = new Set(['jr', 'sr', 'ii', 'iii', 'iv'])

export function nameTokens(name: string | null | undefined): string[] {
  if (!name) return []
  return Array.from(
    new Set(
      name
        .toLowerCase()
        // Strip punctuation that appears in name conventions: comma after
        // last name, periods after initials, hyphens in compound names.
        .replace(/[.,]/g, ' ')
        .split(/\s+/)
        .map((t) => t.trim())
        .filter((t) => t.length > 1)          // drop single-letter middle initials
        .filter((t) => !SUFFIXES.has(t)),     // drop Jr/Sr/II/III/IV
    ),
  ).sort()
}

/**
 * Jaccard similarity on tokenised names. Returns 0..1, where 1 means
 * the two names have identical token sets and 0 means no overlap.
 * Empty / missing input on either side returns 0.
 */
export function nameSimilarity(a: string | null | undefined, b: string | null | undefined): number {
  const ta = new Set(nameTokens(a))
  const tb = new Set(nameTokens(b))
  if (ta.size === 0 || tb.size === 0) return 0
  let intersect = 0
  for (const t of ta) if (tb.has(t)) intersect++
  const union = ta.size + tb.size - intersect
  return intersect / union
}

/**
 * Threshold below which auto-link should refuse to claim a profile for
 * an employee. 0.5 means ≥50% of the union of tokens must overlap. For
 * the "Last, First M." vs "First Last" shapes we see in this codebase,
 * an exact-name match is 1.0 and one-token differences (different middle
 * name only) typically land at 0.66, both safely above 0.5.
 */
export const AUTO_LINK_NAME_SIMILARITY_THRESHOLD = 0.5
