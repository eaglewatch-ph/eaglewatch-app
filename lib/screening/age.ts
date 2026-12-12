/**
 * Full years between birthDate and asOf (both 'YYYY-MM-DD').
 * Pure + timezone-free: parses Y/M/D integers. Returns null when either is missing/unparseable.
 */
export function ageOnDate(birthDate: string | null | undefined, asOf: string): number | null {
  const b = parseYMD(birthDate)
  const a = parseYMD(asOf)
  if (!b || !a) return null
  let age = a.y - b.y
  if (a.m < b.m || (a.m === b.m && a.d < b.d)) age -= 1
  return age
}
function parseYMD(s: string | null | undefined): { y: number; m: number; d: number } | null {
  if (!s) return null
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s)
  if (!m) return null
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3])
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null
  return { y, m: mo, d }
}
