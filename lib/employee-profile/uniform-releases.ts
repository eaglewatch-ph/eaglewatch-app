// lib/employee-profile/uniform-releases.ts
//
// Pure helpers for the Uniform Releases tab. latestReleaseDate mirrors the
// DB trigger (employees.latest_uniform_release = MAX(issued_at)) so the value
// can be unit-tested without the database.

export type UniformReleaseRow = {
  issued_at: string | null
  returned_at: string | null
  quantity: number
  unit_value: number | null
}

/** Pesos for the tab's value text, e.g. ₱1,250.00. */
export function peso(n: number): string {
  return `₱${n.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

/** Most-recent issued_at across rows (mirror of sync_latest_uniform_release). */
export function latestReleaseDate(rows: { issued_at: string | null }[]): string | null {
  const dates = rows.map((r) => r.issued_at).filter((d): d is string => Boolean(d))
  if (dates.length === 0) return null
  return dates.reduce((a, b) => (a > b ? a : b))
}

/** Header summary: total issued qty, outstanding (un-returned) qty, total PHP value. */
export function uniformSummary(rows: UniformReleaseRow[]): {
  issuedCount: number
  outstandingCount: number
  totalValue: number
} {
  let issuedCount = 0
  let outstandingCount = 0
  let totalValue = 0
  for (const r of rows) {
    const qty = r.quantity ?? 0
    issuedCount += qty
    if (!r.returned_at) outstandingCount += qty
    totalValue += qty * (r.unit_value ?? 0)
  }
  return { issuedCount, outstandingCount, totalValue }
}
