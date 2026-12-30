// Vercel cron (daily 22:30 and 00:30 UTC = 06:30 and 08:30 PHT): one morning summary per supervisor login, replacing yesterday's
// unread one. The second run is the retry: it leaves a summary already delivered this morning alone.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { supervisorDailySummary } from '@/lib/cron-health/registry'
import { runSupervisorSummary } from '@/lib/supervisor-summary/run'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

export const GET = withCronHealth(supervisorDailySummary, async (sb) => runSupervisorSummary(sb))
