/**
 * The report to show for each onboarding guard: the FIRST (newest) report whose `movement_type` equals the guard's
 * CURRENT status, so an OJT guard never gets a stale `for_interview` report as the row's main link.
 * `reports` must arrive newest first. A guard with no report of its current stage is absent from the result.
 */
export function latestReportForStage<T extends { guard_id: string; movement_type: string }>(
  reports: T[],
  statusById: Map<string, string>,
): Map<string, T> {
  const byGuard = new Map<string, T>()
  for (const r of reports) {
    const status = statusById.get(r.guard_id)
    if (status && r.movement_type === status && !byGuard.has(r.guard_id)) byGuard.set(r.guard_id, r)
  }
  return byGuard
}
