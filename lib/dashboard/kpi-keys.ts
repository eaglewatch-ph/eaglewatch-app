// lib/dashboard/kpi-keys.ts
// Pure constants + types for the KPI sparklines feature. Lives outside the
// 'use server' kpi-sparklines.ts because Next.js requires every export from a
// 'use server' file to be an async function — and KPI_KEYS is a const array.

// Must match the keys inserted by snapshot_kpis_for_today() (supabase/migrations/
// 20260611090100_kpi_dar_compliance_pct.sql) PLUS the TS-written keys upserted by
// lib/detachments/idof-kpi-snapshot.ts. Renaming any requires a coordinated migration.
export const KPI_KEYS = [
  'idof_coverage_pct',
  'soundoff_compliance_pct_mcdo_ps',
  'open_guard_requests_count',
  'sa_stores_overdue_count',
  'manhour_deviation_wk_hrs',
  'active_workforce_count',
  'dar_compliance_pct',
  'idof_authorized_total',
  'idof_deployed_total',
] as const

export type KpiKey = (typeof KPI_KEYS)[number]

export type KpiSparkline = {
  latest: number | null
  sparkline: Array<number | null>
}
