// app/dashboard/admin/deployment/expiring-files/missing/coverage.ts
// Pure coverage-percent math shared by the on-screen per-type table
// (MissingDocsView.tsx) and its CSV export (MissingByTypeExport.tsx) — a
// single source so the two can never disagree on what a row's percentage is.

/**
 * Never let rounding claim a clean 100% / 0% that contradicts the Missing
 * column beside it — at 1,979 of 1,985 held, Security Licence rounds to
 * 100% while 6 guards are still non-compliant. Reserve 100% for "nobody is
 * missing it" and 0% for "nobody has it"; everything in between is clamped
 * to 1–99%.
 */
export function coveragePct(applicable: number, missing: number): number {
  const have = applicable - missing
  const rawPct = applicable ? Math.round((have / applicable) * 100) : 0
  return missing === 0 ? 100 : have === 0 ? 0 : Math.min(99, Math.max(1, rawPct))
}
