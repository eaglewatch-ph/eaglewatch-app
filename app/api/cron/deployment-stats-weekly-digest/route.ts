// app/api/cron/deployment-stats-weekly-digest/route.ts
//
// Vercel cron, Mondays 00:00 and 04:00 UTC = 08:00 and 12:00 PHT. Emails super admins (and each department manager their own department's variant) last Mon-Sun's deployment statistics against the
// week before, frozen once per week and sent once per week x recipient (lib/deployment-stats/weekly-digest-send.ts). The 12:00 run is the
// retry: it sends only to recipients still without a delivery, and reports `degraded` in cron health when Sunday was never computed.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { deploymentStatsWeeklyDigest } from '@/lib/cron-health/registry'
import { runWeeklyDigest } from '@/lib/deployment-stats/weekly-digest-send'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300 // the first-Monday run also renders last month's PDF once (a 31-day report) before the sends

export const GET = withCronHealth(deploymentStatsWeeklyDigest, (sb) => runWeeklyDigest(sb, new Date()))
