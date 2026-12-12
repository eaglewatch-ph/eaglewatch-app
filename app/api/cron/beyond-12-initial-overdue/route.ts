// app/api/cron/beyond-12-initial-overdue/route.ts
//
// Hourly (:20, Vercel cron): a supervisor-filed Beyond 12 / Unmanned Post report still at Initial 24 hours after filing gets ONE reminder,
// to the two departments (Post Deployment and Manhour, registry kind beyond_12_initial_overdue) and to the filing supervisor
// (beyond_12_initial_overdue_filer). The work (claim, notices, retry release) lives in lib/beyond-12/initial-reminder.ts.
//
// THROWS (a failed run on /cron-health) when the claim function fails; a notice that did not write releases its report so the next hour
// retries it (per-leg de-duplicated) and marks the run degraded. Delivery is at-least-once per leg, about once per report.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { beyond12InitialOverdue } from '@/lib/cron-health/registry'
import { runBeyond12InitialReminder } from '@/lib/beyond-12/initial-reminder'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

export const GET = withCronHealth(beyond12InitialOverdue, async (sb) => ({ ...(await runBeyond12InitialReminder(sb)) }))
