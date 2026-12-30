// Vercel cron (daily 22:30 UTC = 06:30 PHT): one morning summary per supervisor login, replacing yesterday's unread one.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { supervisorDailySummary } from '@/lib/cron-health/registry'
import { runSupervisorSummary } from '@/lib/supervisor-summary/run'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

export const GET = withCronHealth(supervisorDailySummary, async (sb) => runSupervisorSummary(sb))
