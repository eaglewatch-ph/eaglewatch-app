// lib/detachment-health/present-count.ts
//
// Pure helper for the Present / Authorized KPI. The actual DB reads
// (IDOF lookup + dtr_entries count) happen in the server card component
// itself — this file isolates the percent math so it can be unit-tested
// without a Supabase mock.

export function computePresentOverAuthorized(
  present: number,
  authorized: number,
): number | null {
  if (authorized === 0) return null
  return Math.round((present / authorized) * 100)
}
