// Pure, resource-agnostic share-link email helper.
/** Loose-but-sane email check: non-empty local part, single @, dotted domain. */
export function isValidShareEmail(raw: string): boolean {
  const s = (raw ?? '').trim()
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)
}
