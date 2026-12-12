// app/api/cron/guard-fatigue-alert/route.ts
// Daily Vercel-Cron worker: alerts admins about guards at 14+ consecutive duty
// days. Runs 07:45 PHT (23:45 UTC), after the previous day's DTR has settled.
//
// Deduped per streak episode via guard_fatigue_alerts — a standing streak
// alerts on crossing and then only every 7 further days, never daily. Bearer
// auth, admin-client guard, heartbeat and run-outcome recording live in
// withCronHealth.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { guardFatigueAlert } from '@/lib/cron-health/registry'
import { runFatigueAlertSweep } from '@/lib/fatigue/fatigue-sweep'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

// Deliberately never sets `skipped`. Most days nothing newly crosses 14, but
// the handler still reads the full streak population and the ledger — that is
// meaningful work with a real duration, and withCronHealth's convention is that
// `skipped` means a cheap no-op. Flagging quiet days would keep almost every
// run out of the duration baseline and leave the rare firing day unbaselined.
// `scanned` vs `fired` in the payload is what distinguishes quiet from broken.
export const GET = withCronHealth(guardFatigueAlert, async () => ({
  ...(await runFatigueAlertSweep()),
}))
