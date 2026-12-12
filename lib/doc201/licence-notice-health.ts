// lib/doc201/licence-notice-health.ts
// Cron-health verdict of the licence notice sweep inside the daily expiring-documents-sweep run. Pure, constant wording (h14): every problem
// is listed, whatever else was found.
import type { LicenceSweepResult } from './licence-notice-sweep'

export function licenceSweepHealth(r: LicenceSweepResult | null, err: unknown): { degraded?: true; degraded_detail?: string } {
  const problems: string[] = []
  if (err != null) problems.push('licence_sweep_failed')
  if (r) {
    if (r.hrUnreachable > 0) problems.push('licence_hr_unreachable')
    if (r.errors > 0) problems.push('licence_row_errors')
    if (r.timeBudgetHit) problems.push('licence_time_budget')
    if (r.backlog) problems.push('licence_backlog')
  }
  return problems.length > 0 ? { degraded: true, degraded_detail: problems.join('; ') } : {}
}
