// app/api/cron/experience-drain-watch/route.ts
//
// Vercel-Cron (daily 01:45 UTC = 09:45 PHT) watchdog that recomputes the
// experience-drain anomaly (lib/dashboard/anomalies/rules/experience-drain.ts,
// same trailing-30d net-years math the dashboard card and ?preset=30d drill
// use) and escalates it to the admin inbox + email the moment it reads
// `danger` — today the anomaly only shows up if an admin happens to look at
// the dashboard. Bearer auth, admin client (sb), heartbeat + run-outcome
// recording live in withCronHealth; the notification kill-switch =
// notification_registry.enabled (checked inside notifyAdmins).
//
// Dedup: only fires once per PHT calendar day — before calling notifyAdmins,
// checks for an admin_notifications row of this type already created today.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { experienceDrainWatch } from '@/lib/cron-health/registry'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { experienceDrainRule } from '@/lib/dashboard/anomalies/rules/experience-drain'
import { todayPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

const KIND = 'experience.drain_alert'

export const GET = withCronHealth(experienceDrainWatch, async (sb) => {
  const today = todayPHT()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = await experienceDrainRule.compute({ supabase: sb as any, today })

  // A failed underlying read surfaces as `unavailable` (severity 'ok') — throw so
  // withCronHealth records a run FAILURE, rather than silently treating a
  // data-read failure as "no drain".
  if (result.unavailable) throw new Error('experience-drain compute unavailable')

  if (result.severity !== 'danger') return { fired: false, severity: result.severity }

  // Same-day dedup — don't re-alert if the danger read already fired today.
  const { gteUtc, lteUtc } = phtDayBoundsUtc(today)
  const { data: already, error: dupErr } = await sb
    .from('admin_notifications')
    .select('id')
    .eq('type', KIND)
    .gte('created_at', gteUtc)
    .lte('created_at', lteUtc)
    .limit(1)
    .maybeSingle()
  if (dupErr) throw new Error(`admin_notifications dedup check failed: ${dupErr.message}`)
  if (already) return { fired: false, reason: 'already-alerted-today' }

  await notifyAdmins({
    allFailed: 'queue',
    type: KIND,
    priority: 'high',
    title: 'Experience drain — danger',
    body: result.subtitle ?? 'Trailing-30-day net guard experience is in the danger band.',
    payload: { severity: result.severity, subtitle: result.subtitle ?? null },
  })

  // notifyAdmins returns void and swallows insert failures internally — verify the
  // row actually landed (reusing the dedup window) before reporting success, else
  // throw so the drop is recorded as a run FAILURE and is visible to monitoring.
  const { data: landed } = await sb
    .from('admin_notifications')
    .select('id')
    .eq('type', KIND)
    .gte('created_at', gteUtc)
    .lte('created_at', lteUtc)
    .limit(1)
    .maybeSingle()
  if (!landed) throw new Error('notifyAdmins did not persist an admin_notifications row')

  return { fired: true }
})
