// lib/doc201/promise-sweep-health.ts
// Cron-health verdict of the daily doc201-promise-sweep run: which states make it "degraded" and what the detail says. Pure, so the route
// stays thin and the wording is unit-tested. EVERY problem is listed in the detail, whatever else was found (a hit time budget used to hide
// the digest warnings, although they were counted).
import type { OverdueDigestResult } from './overdue-digest'

export type PromiseSweepHealthInput = {
  promise: { errors?: number; timeBudgetHit?: boolean } | null
  scan: { scanErrors?: number } | null
  digest: Pick<OverdueDigestResult, 'digest' | 'deliveredMarkFailed'> | null
}

export function promiseSweepHealth(i: PromiseSweepHealthInput): { degraded?: true; degraded_detail?: string } {
  const outboxErrors = (i.promise?.errors ?? 0) + (i.scan?.scanErrors ?? 0)
  const problems = [
    ...(i.promise?.timeBudgetHit ? ['due-date reminders: time budget reached, the rest resumes tomorrow'] : []),
    ...(outboxErrors > 0 ? [`${outboxErrors} outbox row(s) or scan(s) failed and will be retried`] : []),
    ...(i.digest?.digest === 'failed' ? ['the weekly overdue digest did not go out; a manual re-run sends it'] : []),
    ...(i.digest?.deliveredMarkFailed === true ? ['the weekly overdue digest went out but was not marked delivered (a re-run after 15 minutes could send it again)'] : []),
  ]
  return problems.length > 0 ? { degraded: true, degraded_detail: problems.join('; ') } : {}
}
